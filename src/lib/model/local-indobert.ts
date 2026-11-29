/**
 * Klien ke proses IndoBERT on-premise.
 * Tidak ada Inference API dan tidak ada token Hugging Face.
 * Teks dikirim sebagai field `text`, bukan sebagai instruksi.
 *
 * LOCAL_HOAX_URL kosong berarti mode ringan: n-gram dan heuristik di web,
 * tanpa mencoba 127.0.0.1. URL terisi (tunnel HTTPS atau mesin sendiri)
 * berarti IndoBERT on-premise. Timeout jarak jauh lebih panjang.
 */

export type LocalModelScore = {
  probability: number;
  label: string;
  model: string;
  version: string;
};

export type ModelAvailability = "siap" | "bangun" | "mati" | "offline" | "dilewati" | "ringan";

export type ModelProbe =
  | { state: "siap"; score: LocalModelScore }
  | { state: "bangun"; reason: string }
  | { state: "mati"; reason: string }
  | { state: "dilewati"; reason: string }
  | { state: "ringan"; reason: string };

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const REMOTE_COOLDOWN_MS = 30_000;
let remoteUnavailableUntil = 0;

function pauseRemoteEndpoint(): void {
  remoteUnavailableUntil = Date.now() + REMOTE_COOLDOWN_MS;
}

function remoteEndpointCoolingDown(): boolean {
  return Date.now() < remoteUnavailableUntil;
}

/** Kosong = mode ringan. Web tidak menebak localhost. */
export function indoBertConfigured(): boolean {
  return Boolean(process.env.LOCAL_HOAX_URL?.trim());
}

export function resolveModelEndpoint(): { url: URL; remote: boolean } | null {
  const raw = process.env.LOCAL_HOAX_URL?.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const remote = !LOOPBACK.has(url.hostname);
  if (!remote) {
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return { url, remote: false };
  }
  if (url.protocol !== "https:") return null;
  if (!process.env.LOCAL_MODEL_TOKEN?.trim()) return null;
  return { url, remote: true };
}

function timeoutMs(remote: boolean): number {
  const fromEnv = Number(process.env.MODEL_TIMEOUT_MS);
  if (Number.isFinite(fromEnv) && fromEnv >= 3000 && fromEnv <= 120000) return fromEnv;
  // Web demo tetap responsif bila tunnel on-premise sedang mati atau cold start.
  return remote ? 8000 : 8000;
}

type ActiveTarget = { url: URL; token: string; remote: boolean; stale: boolean };

async function activeTarget(): Promise<ActiveTarget | null> {
  try {
    const store = await import("./endpoint-store");
    const row = await store.readModelEndpoint();
    if (row && store.endpointIsFresh(row)) {
      const url = new URL(row.url);
      return { url, token: row.token, remote: true, stale: false };
    }
    if (row) {
      const env = resolveModelEndpoint();
      if (env) return { url: env.url, token: process.env.LOCAL_MODEL_TOKEN?.trim() || "", remote: env.remote, stale: false };
      const url = new URL(row.url);
      return { url, token: row.token, remote: true, stale: true };
    }
  } catch {
    // Supabase tidak ada atau tabel belum ada. Lanjut ke env.
  }
  const env = resolveModelEndpoint();
  if (!env) return null;
  return { url: env.url, token: process.env.LOCAL_MODEL_TOKEN?.trim() || "", remote: env.remote, stale: false };
}

export async function probeLocalIndoBert(text: string): Promise<ModelProbe> {
  const target = await activeTarget();
  if (!target) {
    return {
      state: "ringan",
      reason: "Tidak ada endpoint IndoBERT. Mode ringan memakai model n-gram dan heuristik di server web.",
    };
  }
  if (target.stale) {
    return { state: "mati", reason: "Heartbeat IndoBERT kedaluwarsa. Mac mungkin mati atau tunnel putus." };
  }
  if (target.remote && remoteEndpointCoolingDown()) {
    return {
      state: "bangun",
      reason: "Layanan IndoBERT sementara tidak merespons. Mode cadangan dipakai tanpa menunggu tunnel.",
    };
  }
  const headers: Record<string, string> = { "content-type": "application/json" };
  const token = target.token;
  if (token) headers["x-kartika-model-token"] = token;
  try {
    const response = await fetch(target.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: text.slice(0, 4000) }),
      signal: AbortSignal.timeout(timeoutMs(target.remote)),
    });
    if (response.status === 401) {
      return { state: "mati", reason: "Token layanan model ditolak." };
    }
    if (!response.ok) {
      if (target.remote && response.status >= 500) pauseRemoteEndpoint();
      return {
        state: target.remote ? "bangun" : "mati",
        reason: `Layanan model menjawab HTTP ${response.status}.`,
      };
    }
    const payload = (await response.json()) as {
      available?: boolean;
      warming?: boolean;
      hoaxProbability?: number;
      label?: string;
      model?: string;
      error?: string;
    };
    if (payload.available && typeof payload.hoaxProbability === "number") {
      remoteUnavailableUntil = 0;
      const model = payload.model || "umn-cyber/indobert-hoax";
      return {
        state: "siap",
        score: {
          probability: Math.min(1, Math.max(0, payload.hoaxProbability)),
          label: payload.label || "LABEL",
          model,
          version: `indobert-local:${model}`,
        },
      };
    }
    return {
      state: "bangun",
      reason: payload.error || "Model belum selesai dimuat.",
    };
  } catch {
    if (target.remote) pauseRemoteEndpoint();
    return {
      state: target.remote ? "bangun" : "mati",
      reason: target.remote
        ? "Layanan IndoBERT on-premise belum menjawab. Tunnel atau proses di Mac mungkin masih memuat bobot."
        : "Proses model lokal tidak menjawab.",
    };
  }
}

export async function classifyWithLocalIndoBert(text: string): Promise<LocalModelScore | null> {
  const probe = await probeLocalIndoBert(text);
  return probe.state === "siap" ? probe.score : null;
}

export async function localIndoBertHealth(): Promise<ModelAvailability> {
  const target = await activeTarget();
  if (!target) return "ringan";
  if (target.stale) return "offline";
  if (target.remote && remoteEndpointCoolingDown()) return "offline";
  try {
    const health = new URL("/health", target.url);
    const response = await fetch(health, { signal: AbortSignal.timeout(target.remote ? 1200 : 800) });
    if (!response.ok) {
      if (target.remote) pauseRemoteEndpoint();
      return "offline";
    }
    const payload = (await response.json()) as { ready?: boolean };
    if (payload.ready) {
      remoteUnavailableUntil = 0;
      return "siap";
    }
    if (target.remote) pauseRemoteEndpoint();
    return "bangun";
  } catch {
    if (target.remote) pauseRemoteEndpoint();
    return "offline";
  }
}
