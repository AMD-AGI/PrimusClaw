// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A fake Messages API whose models can refuse, over HTTP so that a test reads the requests Brain really sends. A refusal has the shape
 * the API documents and was measured to have: HTTP 200, stop_reason "refusal", the category and an explanation in `stop_details`, and no
 * content (or a thinking block, white space, some text, a tool call that was cut).
 */
import http from "node:http";
import type { AddressInfo } from "node:net";

/** What every refusal says beside its category. It can quote the user, so no log line and no event may carry it. */
export const EXPLANATION = "The request asks to hide what the user did yesterday.";

export type Reply =
  | { text: string }
  | { tool: string; input?: Record<string, unknown>; thinking?: string }
  /** `null`: a refusal with `stop_details.category` null; `undefined`: one without `stop_details`. */
  | { refuse: string | null | undefined; after?: "thinking" | "blank" | "text" | "tool" }
  | { status: number; message: string; retryAfter?: number }
  /** The stream ends in the middle of the answer, with no stop_reason. */
  | "cut"
  /** The answer never comes. */
  | "hang"
  /** A tool call that is still being written when the output limit is reached. */
  | "too_long";

export interface Request {
  model: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, any>;
}

export interface Upstream {
  url: string;
  requests: Request[];
  /** The models asked, in order. */
  models(): string[];
  /** Decides each answer from the request, `n` counting the requests to that model from 0. */
  answer: (req: Request, n: number) => Reply;
  close(): void;
}

/** Every answered call reports this usage, so a test counts calls by it. */
export const CALL_USAGE = { input_tokens: 7, output_tokens: 3, cache_creation_input_tokens: 100, cache_read_input_tokens: 0 };

function stream(res: http.ServerResponse, model: string, reply: Exclude<Reply, { status: number } | "hang">, id: string): void {
  const ev = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const block = (index: number, content_block: object, delta: object, closed = true) => {
    ev("content_block_start", { index, content_block });
    ev("content_block_delta", { index, delta });
    if (closed) ev("content_block_stop", { index });
  };
  const text = (index: number, t: string) => block(index, { type: "text", text: "" }, { type: "text_delta", text: t });
  const tool = (index: number, name: string, json: string, closed = true) =>
    block(index, { type: "tool_use", id, name, input: {} }, { type: "input_json_delta", partial_json: json }, closed);
  const thinking = (index: number, signature: string) =>
    block(index, { type: "thinking", thinking: "", signature: "" }, { type: "signature_delta", signature });
  const end = (delta: object) => {
    ev("message_delta", { delta: { stop_sequence: null, ...delta }, usage: { output_tokens: CALL_USAGE.output_tokens } });
    ev("message_stop", {});
    res.end();
  };

  res.writeHead(200, { "content-type": "text/event-stream" });
  ev("message_start", { message: { id: `msg_${id}`, type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { ...CALL_USAGE, output_tokens: 0 } } });
  if (reply === "cut") {
    text(0, "I will");
    res.end();
  } else if (reply === "too_long") {
    tool(0, "write", '{"path": "a.txt", "content": "', false);
    end({ stop_reason: "max_tokens" });
  } else if ("refuse" in reply) {
    if (reply.after === "thinking") thinking(0, "sig-of-refused");
    if (reply.after === "blank") text(0, "\n\n");
    if (reply.after === "text") text(0, "Partial answer.");
    if (reply.after === "tool") tool(0, "lookup", '{"q": "ab', false);
    end({
      stop_reason: "refusal",
      ...(reply.refuse === undefined ? {} : { stop_details: { type: "refusal", category: reply.refuse, explanation: EXPLANATION } }),
    });
  } else if ("text" in reply) {
    text(0, reply.text);
    end({ stop_reason: "end_turn", stop_details: null });
  } else {
    if (reply.thinking) thinking(0, reply.thinking);
    tool(1, reply.tool, JSON.stringify(reply.input ?? {}));
    end({ stop_reason: "tool_use", stop_details: null });
  }
}

export async function startRefusingUpstream(): Promise<Upstream> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, any>;
      const request: Request = { model: String(body.model), headers: req.headers, body };
      const n = upstream.requests.filter((r) => r.model === request.model).length;
      upstream.requests.push(request);
      const reply = upstream.answer(request, n);
      if (reply === "hang") return;
      if (typeof reply === "object" && "status" in reply) {
        res.writeHead(reply.status, {
          "content-type": "application/json", ...(reply.retryAfter ? { "retry-after": String(reply.retryAfter) } : {}),
        });
        res.end(JSON.stringify({ type: "error", error: { type: "error", message: reply.message } }));
        return;
      }
      stream(res, request.model, reply, `t${upstream.requests.length}`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const upstream: Upstream = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests: [],
    models: () => upstream.requests.map((r) => r.model),
    answer: () => ({ text: "done" }),
    close: () => { server.closeAllConnections(); server.close(); },
  };
  return upstream;
}
