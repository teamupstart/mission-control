import { createConnection } from "node:net";
import { readFileSync } from "node:fs";
import { X509Certificate } from "node:crypto";
import { Agent, fetch, Headers, type RequestInit } from "undici";
import { z } from "zod";
import { desktopVoiceEndpointPath, HOST, readToken } from "../shared/harness-runtime.mjs";

export function sendServiceVerifier(path: string, key: string): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection(path);
    const finish = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(2000, () => finish(false));
    socket.once("error", () => finish(false));
    socket.once("close", () => resolve(false));
    socket.once("connect", () => socket.end(key));
    let reply = "";
    socket.on("data", chunk => {
      reply += chunk;
      if (reply.length > 7) finish(false);
    });
    socket.once("end", () => finish(reply === "ok"));
  });
}

/** The only kind of address `serveServiceVerifier` makes. */
export const SERVICE_VERIFIER_PATH = /^\/tmp\/mission-voice-[a-f0-9-]{36}\.sock$/u;

const Endpoint = z.object({ verifier: z.string().regex(SERVICE_VERIFIER_PATH).optional(), port: z.number().int().min(1).max(65535), certificate: z.string().min(1) });

function publishedEndpoint() {
  return Endpoint.parse(JSON.parse(readFileSync(desktopVoiceEndpointPath(), "utf8")));
}

/** Trust comes from the operator's state directory, never from the process answering a port. */
export function desktopVoiceConnection() {
  try {
    const { port, certificate, verifier } = publishedEndpoint();
    const pin = new X509Certificate(Buffer.from(certificate, "base64"));
    const origin = `https://${HOST}:${port}`;
    const dispatcher = new Agent({ connect: {
      ca: pin.toString(), rejectUnauthorized: true,
      checkServerIdentity: (_host, peer) => peer.raw.equals(pin.raw) ? undefined : new Error("Unexpected desktop voice certificate"),
    } });
    function request(path: string, options: RequestInit = {}) {
      const headers = new Headers(options.headers);
      headers.set("x-harness-token", readToken());
      return fetch(origin + path, { ...options, headers, dispatcher, redirect: "error" });
    }
    return {
      origin, certificate, request, verifier,
      stillPublished() {
        try {
          const current = publishedEndpoint();
          return current.port === port && current.certificate === certificate;
        } catch { return false; }
      },
      async postStatus(path: string, body: object, signal: AbortSignal, headers?: Record<string, string>) {
        try {
          const response = await request(path, {
            method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body), signal,
          });
          await response.body?.cancel();
          return { ok: response.ok, status: response.status };
        } catch {
          return undefined;
        }
      },
      close: () => { void dispatcher.destroy(); },
    };
  } catch {
    // Voice may be disabled, or the daemon may still be starting.
    return undefined;
  }
}
