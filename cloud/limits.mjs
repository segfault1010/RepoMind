// Store epoch seconds so scheduled work survives isolate restarts and logout.
const seconds = () => Math.floor(Date.now() / 1000);
export const midnight = () => (Math.floor(seconds() / 86400) + 1) * 86400;
export class Pause extends Error {
  constructor(message, retryAt) {
    super(message);
    this.retryAt = retryAt;
  }
}

export function githubLimit(response) {
  const h = response.headers;
  const exhausted = h.get("x-ratelimit-remaining") === "0";
  if (
    response.status === 429 ||
    (response.status === 403 && (exhausted || h.has("retry-after")))
  ) {
    const until = Math.max(
      seconds() + 60,
      exhausted ? Number(h.get("x-ratelimit-reset")) || 0 : 0,
      seconds() + (Number(h.get("retry-after")) || 0),
    );
    throw new Pause("GitHub request limit reached.", until);
  }
}

export const storageFull = (error) =>
  /database or disk is full|D1.*storage limit|SQLITE_FULL/i.test(
    error?.message,
  );
export const storageMessage =
  "Database storage is full. Contact the workspace owner to free space. Storage does not reset daily.";

export function limitFor(error, service) {
  if (storageFull(error)) return;
  if (error instanceof Pause) return error;
  const text = [
    error?.code,
    error?.internalCode,
    error?.message,
    error?.cause?.message,
  ].join(" ");
  const daily =
    /daily|per day|free allocation|free tier|free plan|neurons/i.test(text);
  const limited =
    /quota|limit|exceed|exhaust|allocation|too many requests/i.test(text);
  if (service === "AI" && (/\b3036\b/.test(text) || (daily && limited)))
    return new Pause(
      "The free AI allowance is used up. It resets at 00:00 UTC. Keyword search still works on indexed files.",
      midnight(),
    );
  if (service === "queue" && daily && limited)
    return new Pause("The free daily queue allowance is used up.", midnight());
  if (service === "queue")
    return new Pause(
      "The indexing queue is temporarily unavailable or at capacity.",
      seconds() + 60,
    );
  if (
    service === "AI" &&
    (error?.status === 429 ||
      error?.httpStatus === 429 ||
      /\b(429|3040)\b|capacity|rate limit|too many requests/i.test(text))
  )
    return new Pause(
      "AI is temporarily at capacity. Try keyword search or retry shortly.",
      seconds() + 60,
    );
  if (/D1|database|rows read|rows written/i.test(text) && daily && limited)
    return new Pause(
      "The free database allowance is used up. It resets at 00:00 UTC.",
      midnight(),
    );
}

export async function ai(env, model, input) {
  try {
    return await env.AI.run(model, input);
  } catch (error) {
    throw limitFor(error, "AI") ?? error;
  }
}

export function limitDetail(pause) {
  return (
    pause.message +
    " Retry after " +
    new Date(pause.retryAt * 1000).toUTCString() +
    "."
  );
}
