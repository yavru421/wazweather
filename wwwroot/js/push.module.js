// push.module.js — Clean Web Push Subscription Interop for WaZWeather v6

const VAPID_PUBLIC_KEY = "BMb36GOhjyJJzODjpDxXhmv7PZxyR-e2miXbuOakZESk83z-TgtgobvOXYIWGkgaDTREY9A5XcaXDTBfWQToHOM";

function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = window.atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export async function getPushStatus() {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
    return { supported: false, subscribed: false, message: "iOS: Share → Add to Home Screen to enable push alerts." };
  }
  try {
    const reg = await navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" });
    const sub = await reg.pushManager.getSubscription();
    return { supported: true, subscribed: !!sub, message: sub ? "Alerts armed on Cloudflare Edge." : "Not subscribed" };
  } catch (err) {
    return { supported: false, subscribed: false, message: err?.message || "Service worker failed." };
  }
}

export async function subscribePush(prefWeather, prefRiver, prefAqi) {
  const perm = await Notification.requestPermission();
  if (perm !== "granted") {
    return { ok: false, message: "Notification permission denied." };
  }
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
  });
  const payload = {
    ...sub.toJSON(),
    preferences: { weather: !!prefWeather, river: !!prefRiver, aqi: !!prefAqi },
  };
  const res = await fetch("/subscribe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) return { ok: false, message: `Server rejected (${res.status})` };
  return { ok: true, message: "Alerts armed for your device." };
}

export async function unsubscribePush() {
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (sub) {
    await fetch("/unsubscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(sub.toJSON()),
    }).catch(() => {});
    await sub.unsubscribe();
  }
  return { ok: true, message: "Alerts disabled." };
}
