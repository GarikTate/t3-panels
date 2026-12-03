// @effect-diagnostics globalTimers:off -- This protocol broker owns cancellable request deadlines outside the Effect runtime.
import {
  DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION,
  type DesktopAppActivationFailure,
  type DesktopAppActivationRequest,
  type DesktopAppActivationResponse,
  isNewChatLinkHref,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";

interface PendingActivation {
  readonly request: DesktopAppActivationRequest;
  readonly resolve: (response: DesktopAppActivationResponse) => void;
  timeout: ReturnType<typeof setTimeout> | null;
  expiresAtEpochMs: number | null;
  readonly response: Promise<DesktopAppActivationResponse>;
  dispatched: boolean;
}

type RendererSender = (request: DesktopAppActivationRequest) => void;

function failure(
  requestId: string,
  code: DesktopAppActivationFailure["code"],
  message: string,
): DesktopAppActivationFailure {
  return {
    version: DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION,
    requestId,
    ok: false,
    code,
    message,
  };
}

export class DesktopAppActivationBroker {
  readonly #pending = new Map<string, PendingActivation>();
  readonly #requestTimeoutMs: number;
  readonly #activate: () => void;
  readonly #clock = Clock.Clock.defaultValue();
  #renderer: RendererSender | null = null;
  #closed = false;

  constructor(input: { readonly requestTimeoutMs: number; readonly activate: () => void }) {
    this.#requestTimeoutMs = input.requestTimeoutMs;
    this.#activate = input.activate;
  }

  request(request: DesktopAppActivationRequest): Promise<DesktopAppActivationResponse> {
    if (this.#closed) {
      return Promise.resolve(
        failure(request.requestId, "renderer-unavailable", "T3 Code is shutting down."),
      );
    }
    if (this.#pending.has(request.requestId)) {
      return Promise.resolve(
        failure(request.requestId, "invalid-request", "The request id is already in use."),
      );
    }
    if (request.type === "open-thread" && !isNewChatLinkHref(request.href)) {
      const duplicate = [...this.#pending.values()].find(
        (pending) =>
          pending.request.type === "open-thread" && pending.request.href === request.href,
      );
      if (duplicate) {
        this.#activate();
        return duplicate.response.then((response) => ({
          ...response,
          requestId: request.requestId,
        }));
      }
    }

    let resolve!: (response: DesktopAppActivationResponse) => void;
    const response = new Promise<DesktopAppActivationResponse>((done) => {
      resolve = done;
    });
    const timeout = request.type === "open-thread" ? null : this.#deadline(request.requestId);
    this.#pending.set(request.requestId, {
      request,
      resolve,
      timeout,
      expiresAtEpochMs:
        request.type === "open-thread"
          ? null
          : this.#clock.currentTimeMillisUnsafe() + this.#requestTimeoutMs,
      response,
      dispatched: false,
    });

    this.#activate();
    this.#flush();
    return response;
  }

  registerRenderer(send: RendererSender): void {
    this.#renderer = send;
    this.#flush();
  }

  clearRenderer(): void {
    this.#renderer = null;
    for (const pending of this.#pending.values()) {
      if (pending.dispatched) {
        this.#settle(
          failure(
            pending.request.requestId,
            "renderer-unavailable",
            "The T3 Code window closed before it opened the project.",
          ),
        );
      }
    }
  }

  complete(response: DesktopAppActivationResponse): void {
    this.#settle(response);
  }

  isPending(requestId: string): boolean {
    const pending = this.#pending.get(requestId);
    return (
      pending !== undefined &&
      pending.dispatched &&
      (pending.expiresAtEpochMs === null ||
        this.#clock.currentTimeMillisUnsafe() < pending.expiresAtEpochMs)
    );
  }

  cancel(requestId: string): void {
    this.#settle(
      failure(requestId, "renderer-unavailable", "The command closed before T3 Code was ready."),
    );
  }

  close(): void {
    this.#closed = true;
    this.#renderer = null;
    for (const pending of this.#pending.values()) {
      this.#settle(
        failure(pending.request.requestId, "renderer-unavailable", "T3 Code is shutting down."),
      );
    }
  }

  #flush(): void {
    const renderer = this.#renderer;
    if (renderer === null) return;
    if ([...this.#pending.values()].some((pending) => pending.dispatched)) return;

    for (const pending of this.#pending.values()) {
      if (pending.dispatched) continue;
      try {
        pending.expiresAtEpochMs ??= this.#clock.currentTimeMillisUnsafe() + this.#requestTimeoutMs;
        pending.timeout ??= this.#deadline(pending.request.requestId);
        pending.dispatched = true;
        renderer(
          pending.request.type === "open-thread"
            ? { ...pending.request, expiresAtEpochMs: pending.expiresAtEpochMs }
            : pending.request,
        );
      } catch {
        pending.dispatched = false;
        this.#renderer = null;
      }
      return;
    }
  }

  #deadline(requestId: string): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      this.#settle(
        failure(
          requestId,
          "request-timeout",
          "The desktop app did not finish opening the request in time.",
        ),
      );
    }, this.#requestTimeoutMs);
  }

  #settle(response: DesktopAppActivationResponse): void {
    const pending = this.#pending.get(response.requestId);
    if (!pending) return;
    if (pending.timeout !== null) clearTimeout(pending.timeout);
    this.#pending.delete(response.requestId);
    pending.resolve(response);
    this.#flush();
  }
}
