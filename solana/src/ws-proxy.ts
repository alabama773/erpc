/**
 * WebSocket failover proxy for the Solana gateway.
 *
 * Solana pub/sub (logsSubscribe, slotSubscribe, ...) runs over a long-lived
 * WebSocket, which a plain request/response HTTP proxy cannot forward. This
 * proxy lets a client (e.g. the live indexer) open ONE WebSocket to the gateway
 * and get the same multi-provider failover the HTTP side has.
 *
 * The hard part is that subscriptions are STATEFUL: when we fail over to another
 * provider, the new provider issues DIFFERENT subscription ids. So the proxy
 * hands the client a STABLE "gateway subscription id" and keeps an internal map
 * of gateway-id <-> current-upstream-id. On failover it reconnects, re-sends
 * every active subscribe request, and re-points the map at the new upstream ids.
 * The client keeps using its stable id and never notices the switch - that is
 * what makes this real failover rather than a dumb passthrough.
 *
 *   client ⇄ [gateway WS proxy] ⇄ upstream provider WS (helius -> public -> ...)
 */
import { WebSocketServer, WebSocket } from "ws";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import type { ProviderConfig } from "./config.js";

/** Map an http(s) provider URL to its ws(s) equivalent. */
function toWsUrl(httpUrl: string): string {
  const u = new URL(httpUrl);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  return u.toString();
}

/** Hide any ?api-key=... when logging a provider URL. */
function redact(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return url;
  }
}

/** An active subscription tracked so it can be re-established after failover. */
interface Subscription {
  /** The client's original request id, used to ack the FIRST subscribe only. */
  clientReqId: unknown;
  /** The original subscribe message, re-sent verbatim on every failover. */
  request: Record<string, unknown>;
  /** Current upstream subscription id, or null until (re)confirmed. */
  upstreamSubId: number | null;
  /** Whether the client has already received its subscribe ack. */
  acked: boolean;
}

/** A request forwarded upstream, awaiting its response, keyed by upstream req id. */
type Pending =
  | { kind: "subscribe"; gatewaySubId: number }
  | { kind: "unsubscribe"; gatewaySubId: number; clientReqId: unknown }
  | { kind: "passthru"; clientReqId: unknown };

/**
 * One client WebSocket and its failover-capable upstream connection. All the
 * subscription-id remapping state lives here, per client.
 */
class ClientSession {
  private upstream?: WebSocket;
  private providerIndex = 0;
  private nextGatewaySubId = 1;
  private nextUpstreamReqId = 1;
  private closed = false;
  private reconnectDelay = 500;
  /** Passthru (non-subscribe) messages queued until the upstream is open. */
  private queue: string[] = [];
  /** gateway sub id -> subscription (source of truth for re-subscription). */
  private subs = new Map<number, Subscription>();
  /** current upstream sub id -> gateway sub id (for rewriting notifications). */
  private upstreamToGw = new Map<number, number>();
  /** upstream request id -> what we're waiting for. */
  private pending = new Map<number, Pending>();

  constructor(
    private readonly client: WebSocket,
    private readonly wsUrls: { name: string; url: string }[],
    private readonly logPrefix: string,
  ) {
    client.on("message", (data) => this.onClientMessage(data.toString()));
    client.on("close", () => this.shutdown());
    client.on("error", () => this.shutdown());
    this.connectUpstream();
  }

  // ---- upstream connection + failover --------------------------------------

  private connectUpstream(): void {
    if (this.closed) return;
    const ep = this.wsUrls[this.providerIndex % this.wsUrls.length]!;
    console.error(`${this.logPrefix} connecting upstream ${ep.name} (${redact(ep.url)})`);
    const up = new WebSocket(ep.url);
    this.upstream = up;

    up.on("open", () => {
      this.reconnectDelay = 500;
      console.error(`${this.logPrefix} upstream ${ep.name} open - re-establishing ${this.subs.size} subscription(s)`);
      // Re-subscribe everything (covers both the initial subscribe and failover).
      for (const [gwId, sub] of this.subs) {
        const upReqId = this.nextUpstreamReqId++;
        this.pending.set(upReqId, { kind: "subscribe", gatewaySubId: gwId });
        up.send(JSON.stringify({ ...sub.request, id: upReqId }));
      }
      // Flush queued passthru requests.
      for (const msg of this.queue.splice(0)) up.send(msg);
    });

    up.on("message", (data) => this.onUpstreamMessage(data.toString()));

    up.on("close", () => this.onUpstreamDown(ep.name, "close"));
    up.on("error", (e) => {
      console.error(`${this.logPrefix} upstream ${ep.name} error: ${e instanceof Error ? e.message : e}`);
      // 'close' fires after 'error' and drives the reconnect; nothing to do here.
    });
  }

  private onUpstreamDown(name: string, why: string): void {
    if (this.closed) return;
    // Invalidate current upstream sub ids; the gateway ids stay valid and will
    // be remapped when the next provider confirms the re-subscriptions.
    this.upstreamToGw.clear();
    this.pending.clear();
    for (const sub of this.subs.values()) sub.upstreamSubId = null;

    this.providerIndex++;
    const next = this.wsUrls[this.providerIndex % this.wsUrls.length]!;
    console.error(
      `${this.logPrefix} upstream ${name} ${why} - failing over to ${next.name} in ${this.reconnectDelay}ms`,
    );
    setTimeout(() => this.connectUpstream(), this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 15_000);
  }

  // ---- client -> upstream --------------------------------------------------

  private onClientMessage(raw: string): void {
    let msg: { id?: unknown; method?: string; params?: unknown[] };
    try {
      msg = JSON.parse(raw);
    } catch {
      return; // ignore garbage
    }
    const method = typeof msg.method === "string" ? msg.method : "";

    if (method.endsWith("Subscribe") && !method.endsWith("Unsubscribe")) {
      // Allocate a stable gateway sub id and remember the request for failover.
      const gwId = this.nextGatewaySubId++;
      this.subs.set(gwId, { clientReqId: msg.id ?? null, request: msg as Record<string, unknown>, upstreamSubId: null, acked: false });
      // Send now ONLY if the upstream is already open. If it is not open yet,
      // do NOT queue it - the `open` handler re-establishes every entry in the
      // subs map, so queuing here too would subscribe twice.
      if (this.upstream && this.upstream.readyState === WebSocket.OPEN) {
        const upReqId = this.nextUpstreamReqId++;
        this.pending.set(upReqId, { kind: "subscribe", gatewaySubId: gwId });
        this.upstream.send(JSON.stringify({ ...msg, id: upReqId }));
      }
      return;
    }

    if (method.endsWith("Unsubscribe")) {
      // Client passes a GATEWAY sub id; translate to the current upstream id.
      const gwId = Number((msg.params ?? [])[0]);
      const sub = this.subs.get(gwId);
      if (!sub || sub.upstreamSubId == null) {
        // Unknown or not currently mapped: ack success so the client isn't stuck.
        this.sendClient(JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, result: true }));
        if (sub) this.subs.delete(gwId);
        return;
      }
      const upReqId = this.nextUpstreamReqId++;
      this.pending.set(upReqId, { kind: "unsubscribe", gatewaySubId: gwId, clientReqId: msg.id ?? null });
      this.sendUpstream(JSON.stringify({ ...msg, id: upReqId, params: [sub.upstreamSubId] }));
      return;
    }

    // Any other request: forward with a gateway req id, map response back.
    const upReqId = this.nextUpstreamReqId++;
    this.pending.set(upReqId, { kind: "passthru", clientReqId: msg.id ?? null });
    this.sendUpstream(JSON.stringify({ ...msg, id: upReqId }));
  }

  private sendUpstream(msg: string): void {
    if (this.upstream && this.upstream.readyState === WebSocket.OPEN) {
      this.upstream.send(msg);
    } else {
      this.queue.push(msg);
    }
  }

  // ---- upstream -> client --------------------------------------------------

  private onUpstreamMessage(raw: string): void {
    let msg: {
      id?: unknown;
      result?: unknown;
      error?: unknown;
      method?: string;
      params?: { subscription?: number; result?: unknown };
    };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    // A response to one of our forwarded requests.
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const upReqId = Number(msg.id);
      const p = this.pending.get(upReqId);
      if (!p) return;
      this.pending.delete(upReqId);

      if (p.kind === "subscribe") {
        const sub = this.subs.get(p.gatewaySubId);
        if (!sub) return;
        if (msg.error !== undefined) {
          // Subscribe failed on this provider. Surface only if never acked
          // (initial attempt); after failover we just wait for the next retry.
          if (!sub.acked) {
            this.sendClient(JSON.stringify({ jsonrpc: "2.0", id: sub.clientReqId, error: msg.error }));
            this.subs.delete(p.gatewaySubId);
          }
          return;
        }
        const upstreamSubId = Number(msg.result);
        sub.upstreamSubId = upstreamSubId;
        this.upstreamToGw.set(upstreamSubId, p.gatewaySubId);
        // Ack the client with the STABLE gateway id, but only the first time.
        if (!sub.acked) {
          sub.acked = true;
          this.sendClient(JSON.stringify({ jsonrpc: "2.0", id: sub.clientReqId, result: p.gatewaySubId }));
        }
        return;
      }

      if (p.kind === "unsubscribe") {
        const sub = this.subs.get(p.gatewaySubId);
        if (sub && sub.upstreamSubId != null) this.upstreamToGw.delete(sub.upstreamSubId);
        this.subs.delete(p.gatewaySubId);
        this.sendClient(JSON.stringify({ jsonrpc: "2.0", id: p.clientReqId, result: msg.result ?? true }));
        return;
      }

      // passthru
      this.sendClient(JSON.stringify({ ...msg, id: p.clientReqId }));
      return;
    }

    // A subscription notification: rewrite the upstream sub id to the gateway id.
    if (typeof msg.method === "string" && msg.method.endsWith("Notification") && msg.params) {
      const upstreamSubId = msg.params.subscription;
      if (typeof upstreamSubId !== "number") return;
      const gwId = this.upstreamToGw.get(upstreamSubId);
      if (gwId === undefined) return; // stale (from a provider we failed away from)
      const rewritten = { ...msg, params: { ...msg.params, subscription: gwId } };
      this.sendClient(JSON.stringify(rewritten));
      return;
    }
    // Anything else (unexpected) is dropped.
  }

  private sendClient(msg: string): void {
    if (this.client.readyState === WebSocket.OPEN) this.client.send(msg);
  }

  private shutdown(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.upstream?.close();
    } catch {
      /* ignore */
    }
    try {
      this.client.close();
    } catch {
      /* ignore */
    }
  }
}

/**
 * Attach a WebSocket failover proxy to an existing HTTP server. Every client
 * WebSocket connection gets its own ClientSession with independent failover.
 */
export function attachWsProxy(server: Server, providers: ProviderConfig[]): void {
  const wsUrls = providers.map((p) => ({ name: p.name, url: toWsUrl(p.url) }));
  const wss = new WebSocketServer({ noServer: true });
  let connSeq = 0;

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    wss.handleUpgrade(req, socket, head, (client) => {
      const id = ++connSeq;
      console.error(`[ws-proxy] client #${id} connected (${wsUrls.length} upstream provider(s))`);
      new ClientSession(client, wsUrls, `[ws-proxy #${id}]`);
    });
  });

  console.error(`WebSocket failover proxy attached (upstreams: ${wsUrls.map((w) => w.name).join(" -> ")})`);
}
