// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { createPortForward } from './pod-discovery';

const openStream = vi.hoisted(() => vi.fn());
vi.mock('@kinvolk/headlamp-plugin/lib/ApiProxy', () => ({ stream: openStream }));

function connect() {
  const ws = { readyState: WebSocket.OPEN, send: vi.fn() };
  const host = { cancel: vi.fn(), getSocket: vi.fn(() => ws) };
  openStream.mockReturnValueOnce(host);
  const link = createPortForward('gadget-bfzdn', 'minikube', 'gadget');
  const [path, receive, options] = openStream.mock.lastCall!;
  return { link, host, ws, path, receive, options };
}

it('uses the host-authenticated binary stream and delivers the first channel frame exactly once', () => {
  const { link, ws, path, receive, options } = connect();
  expect(path).toBe('/api/v1/namespaces/gadget/pods/gadget-bfzdn/portforward?ports=8080');
  expect(options).toMatchObject({ cluster: 'minikube', isJson: false, reconnectOnFailure: false });
  expect(options.additionalProtocols).toContain('v4.channel.k8s.io');
  const frames: ArrayBuffer[] = [];
  link.socket.addEventListener('message', event => frames.push((event as MessageEvent).data));
  const first = new Uint8Array([0, 144, 31]).buffer;
  receive(first);
  expect(frames).toEqual([first]);
  expect(link.socket.readyState).toBe(WebSocket.OPEN);
  link.socket.send(first);
  expect(ws.send).toHaveBeenCalledWith(first);
  const closed = vi.fn();
  link.socket.addEventListener('close', closed);
  options.failCb();
  link.cancel();
  expect(closed).toHaveBeenCalledTimes(1);
  expect(link.socket.readyState).toBe(WebSocket.CLOSED);
});

it('closes a late host socket instead of delivering a frame after cancellation', () => {
  const { link, host, ws, receive } = connect();
  let published = false;
  const close = vi.fn();
  host.cancel.mockImplementation(() => {
    if (published) close();
  });
  const onMessage = vi.fn();
  link.socket.addEventListener('message', onMessage);
  link.cancel();
  published = true;
  receive(new ArrayBuffer(3));
  expect(close).toHaveBeenCalledOnce();
  expect(onMessage).not.toHaveBeenCalled();
  expect(ws.send).not.toHaveBeenCalled();
});
