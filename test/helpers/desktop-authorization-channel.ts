import { EventEmitter } from "node:events";
import { serveSessionControlAuthorization } from "../../src/main/session-control-authorization.ts";
import { sessionControlAuthorization } from "../../src/server/session-control-authorization.ts";

export function desktopAuthorizationChannel() {
  const child = Object.assign(new EventEmitter(), { postMessage: (data: unknown) => port.emit("message", { data }) });
  const port = Object.assign(new EventEmitter(), {
    postMessage: (data: unknown) => child.emit("message", data),
  });
  serveSessionControlAuthorization(child as never);
  return { port, authorize: sessionControlAuthorization(port as never) };
}
