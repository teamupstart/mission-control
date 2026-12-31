import type { IncomingHttpHeaders } from "node:http";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { FakeSelector } from "./fake-guidance-selector.mjs";

export function createGuidanceServer(mode?: string, args?: string[], selector?: FakeSelector | null): Server;

export interface GuidanceHttpServer {
  url: string;
  requests: Array<{ method: string; headers: IncomingHttpHeaders }>;
  calls: Array<{ name: string; arguments: unknown }>;
  close(): Promise<void>;
}

export function startGuidanceHttp(options?: { mode?: string; args?: string[]; json?: boolean; selector?: FakeSelector | null }): Promise<GuidanceHttpServer>;
