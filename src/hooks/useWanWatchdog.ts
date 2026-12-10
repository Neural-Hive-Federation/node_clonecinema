import { useEffect, useRef, useState } from "react";

export function useWanWatchdog(idleTimeoutMinutes = 10) {
  const [showModal, setShowModal] = useState(false);
  const [isWanOnline, setIsWanOnline] = useState(false);
  const lastActivityRef = useRef(Date.now());
  const nextCheckAtRef = useRef(0);
  const idleTimeoutMs = idleTimeoutMinutes * 60 * 1000;

  // Actualizar última actividad del usuario en cualquier interacción
  useEffect(() => {
    const handleActivity = () => {
      lastActivityRef.current = Date.now();
      nextCheckAtRef.current = 0;
    };

    window.addEventListener("mousemove", handleActivity);
    window.addEventListener("keydown", handleActivity);
    window.addEventListener("click", handleActivity);
    window.addEventListener("scroll", handleActivity);

    return () => {
      window.removeEventListener("mousemove", handleActivity);
      window.removeEventListener("keydown", handleActivity);
      window.removeEventListener("click", handleActivity);
      window.removeEventListener("scroll", handleActivity);
    };
  }, []);

  // Revisión periódica de inactividad
  useEffect(() => {
    const interval = setInterval(async () => {
      const now = Date.now();
      const idleTime = now - lastActivityRef.current;

      // Si ha pasado el tiempo de inactividad y el modal no está ya abierto
      if (idleTime >= idleTimeoutMs && !showModal && now >= nextCheckAtRef.current) {
        try {
          const res = await fetch("/api/wan/status");
          let online = false;
          if (res.ok) {
            const data = await res.json();
            online = Boolean(data.online);
          }

          // Un solo watchdog para las dos GPUs: Wan 2.2 y el nodo SadTalker.
          if (!online) {
            const nodeRes = await fetch("/api/modes/rpg/node/status").catch(() => null);
            if (nodeRes?.ok) {
              const node = await nodeRes.json();
              online = Boolean(node.online);
            }
          }

          if (online) {
            setIsWanOnline(true);
            setShowModal(true);
          } else {
            setIsWanOnline(false);
            // Si ninguna GPU está encendida, espaciar las revisiones a 5 min.
            nextCheckAtRef.current = now + 5 * 60 * 1000;
          }
        } catch {
          // Ignorar fallos de red esporádicos y espaciar reintento
          nextCheckAtRef.current = now + 2 * 60 * 1000;
        }
      }
    }, 20000); // Chequeo cada 20 segundos

    return () => clearInterval(interval);
  }, [idleTimeoutMs, showModal]);

  const handleExtendSession = async () => {
    try {
      await fetch("/api/wan/keepalive", { method: "POST" });
    } catch {}
    try {
      // El healthcheck del nodo renueva su watchdog de Kaggle.
      await fetch("/api/modes/rpg/node/status");
    } catch {}
    lastActivityRef.current = Date.now();
    setShowModal(false);
  };

  const handleShutdown = async () => {
    try {
      await fetch("/api/wan/shutdown", { method: "POST" });
    } catch {}
    try {
      await fetch("/api/modes/rpg/node/shutdown", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "IDLE_TIMEOUT_FRONTEND" }),
      });
    } catch {}
    lastActivityRef.current = Date.now();
    setShowModal(false);
  };

  return {
    showModal,
    isWanOnline,
    handleExtendSession,
    handleShutdown,
  };
}
