import { useEffect, useState } from "react";
import { ChevronDown, Gauge, RefreshCw } from "lucide-react";
import { responseDetail } from "./stream";

type Meter = { name: string; limit: number; left: number | null };
type Usage = {
  measured: number | null;
  reset: number;
  daily: Meter[];
  storage: Meter;
  repositories: Meter;
};
function quotaText(item: Meter) {
  return item.left === null
    ? "Unavailable"
    : item.left.toLocaleString() +
        " of " +
        item.limit.toLocaleString() +
        " left";
}
function Bar({ item }: { item: Meter }) {
  const { name, left, limit } = item;
  return (
    <div
      className="usage-item"
      data-level={
        left === null
          ? "unknown"
          : left === 0
            ? "empty"
            : left / limit <= 0.2
              ? "low"
              : "ok"
      }
    >
      <div>
        <span>{name}</span>
        <b>{quotaText(item)}</b>
      </div>
      {left !== null && (
        <progress aria-label={name + " remaining"} max={limit} value={left} />
      )}
    </div>
  );
}
function localTime(seconds: number) {
  return new Date(seconds * 1000).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
}
export default function UsageIndicator({ count }: { count: number }) {
  const [data, setData] = useState<Usage>();
  const [open, toggle] = useState(false);
  const [error, setError] = useState("");
  const [refresh, reload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [clock, tick] = useState(0);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    async function read() {
      setBusy(true);
      let delay = 300000;
      try {
        const response = await fetch("/api/v1/usage", {
          cache: "no-store",
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(10000),
          ]),
        });
        if (!response.ok)
          throw Error(
            await responseDetail(response, "Usage is temporarily unavailable."),
          );
        const result: Usage = await response.json();
        if (!result?.daily?.length || !result.repositories || !result.storage)
          throw Error("Usage is temporarily unavailable.");
        if (active) {
          setData(result);
          setError("");
          delay = Math.min(
            delay,
            Math.max(5000, result.reset * 1000 - Date.now() + 1500),
          );
        }
      } catch (e) {
        if (active)
          setError(
            e instanceof Error && e.name === "Error"
              ? e.message
              : "Usage is temporarily unavailable.",
          );
      } finally {
        if (active) {
          tick(Date.now() / 1000);
          setBusy(false);
          timer = setTimeout(read, delay);
        }
      }
    }
    void read();
    const clockTimer = setInterval(() => tick(Date.now() / 1000), 30000);
    return () => {
      active = false;
      controller.abort();
      clearTimeout(timer);
      clearInterval(clockTimer);
    };
  }, [refresh, count]);
  const current = data && data.reset > clock ? data : undefined;
  const stale = current?.measured && clock - current.measured > 1800;
  const ai = current?.daily[0];
  const warning = current?.daily.find(
    (d) => d.left !== null && d.left / d.limit <= 0.2,
  );
  return (
    <>
      <button
        className="usage-toggle"
        aria-expanded={open}
        aria-controls="usage-panel"
        onClick={() => toggle(!open)}
      >
        <Gauge size={16} /> Free tier
        {error || stale ? (
          <span>Update delayed</span>
        ) : warning ? (
          <span className="usage-warning">
            {warning.name} · {warning.left?.toLocaleString()} left
          </span>
        ) : ai && ai.left !== null ? (
          <span>{Math.floor((ai.left * 100) / ai.limit)}% AI left</span>
        ) : null}
        <ChevronDown size={14} />
      </button>
      <div
        className="usage-panel"
        id="usage-panel"
        hidden={!open}
        aria-label="Free tier usage"
        role="region"
      >
        <div className="usage-title">
          <div>
            <b>Shared daily allowance</b>
            {current && <p>Resets {localTime(current.reset)} · midnight UTC</p>}
          </div>
          <button
            onClick={() => reload((n) => n + 1)}
            disabled={busy}
            aria-label="Refresh usage"
          >
            <RefreshCw size={15} className={busy ? "spin" : ""} />
            Refresh
          </button>
        </div>
        {error && <p role="status">{error}</p>}
        {!current && !error && <p>Checking usage…</p>}
        {current && (
          <>
            <div className="usage-grid">
              {current.daily.map((item) => (
                <Bar key={item.name} item={item} />
              ))}
            </div>
            <p>
              {current.measured
                ? (stale ? "Update delayed. Last reading" : "Measured") +
                  " " +
                  localTime(current.measured) +
                  ". Estimates are shared across users and may lag."
                : "Waiting for today’s first Cloudflare reading."}
            </p>
            <div className="usage-grid usage-capacity">
              <Bar item={current.repositories} />
              <Bar item={current.storage} />
            </div>
            <p>
              Repository slots are personal. Storage is shared. Neither resets
              daily.
            </p>
          </>
        )}
      </div>
    </>
  );
}
