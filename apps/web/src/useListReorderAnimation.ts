import { useCallback, useLayoutEffect, useRef } from "react";

const DEFAULT_REORDER_TRANSITION = "transform 240ms cubic-bezier(0.2, 0.9, 0.2, 1)";
const TRANSITION_CLEANUP_FALLBACK_MS = 320;

function reducedMotionPreferred(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function readItemTopInParent(node: HTMLElement): number {
  const nodeRect = node.getBoundingClientRect();
  const parent = node.parentElement;
  if (!(parent instanceof HTMLElement)) return nodeRect.top;
  const parentRect = parent.getBoundingClientRect();
  return nodeRect.top - parentRect.top + parent.scrollTop;
}

function readCurrentTranslateY(node: HTMLElement): number {
  const inlineTransform = node.style.transform || "";
  const computedTransform =
    typeof window !== "undefined" && typeof window.getComputedStyle === "function"
      ? window.getComputedStyle(node).transform || ""
      : "";
  const source = computedTransform && computedTransform !== "none" ? computedTransform : inlineTransform;
  if (!source || source === "none") return 0;

  const matrixMatch = /matrix\(([^)]+)\)/.exec(source);
  if (matrixMatch?.[1]) {
    const parts = matrixMatch[1].split(",").map((part) => Number.parseFloat(part.trim()));
    const ty = parts[5];
    return typeof ty === "number" && Number.isFinite(ty) ? ty : 0;
  }
  const matrix3dMatch = /matrix3d\(([^)]+)\)/.exec(source);
  if (matrix3dMatch?.[1]) {
    const parts = matrix3dMatch[1].split(",").map((part) => Number.parseFloat(part.trim()));
    const ty = parts[13];
    return typeof ty === "number" && Number.isFinite(ty) ? ty : 0;
  }
  const translateMatch = /translateY\(\s*([+-]?\d*\.?\d+)px\s*\)/.exec(source);
  if (translateMatch?.[1]) {
    const ty = Number.parseFloat(translateMatch[1]);
    return Number.isFinite(ty) ? ty : 0;
  }
  return 0;
}

export interface UseListReorderAnimationOptions {
  reorderTransition?: string;
  resetKey?: string;
}

export interface ListReorderAnimation<T extends HTMLElement> {
  bindItemRef: (itemId: string) => (node: T | null) => void;
  removeItem: (itemId: string) => void;
}

interface ActiveTransitionCleanup {
  cancel: () => void;
}

export function useListReorderAnimation<T extends HTMLElement>(
  itemIds: string[],
  options: UseListReorderAnimationOptions = {},
): ListReorderAnimation<T> {
  const itemRefs = useRef<Map<string, T>>(new Map());
  const boundRefCallbacks = useRef<Map<string, (node: T | null) => void>>(new Map());
  const prevTopByItemId = useRef<Map<string, number>>(new Map());
  const activeCleanupById = useRef<Map<string, ActiveTransitionCleanup>>(new Map());
  const pendingRafRef = useRef<number | null>(null);
  const reorderTransition = options.reorderTransition ?? DEFAULT_REORDER_TRANSITION;

  const cancelPendingFrame = useCallback((): void => {
    if (pendingRafRef.current !== null) {
      window.cancelAnimationFrame(pendingRafRef.current);
      pendingRafRef.current = null;
    }
  }, []);

  const clearItemTransition = useCallback((itemId: string, node?: HTMLElement): void => {
    const active = activeCleanupById.current.get(itemId);
    if (active) {
      active.cancel();
      activeCleanupById.current.delete(itemId);
    }
    if (node) {
      node.style.transition = "";
      node.style.transform = "";
      node.style.willChange = "";
    }
  }, []);

  useLayoutEffect(() => {
    cancelPendingFrame();
    for (const [id, cleanup] of activeCleanupById.current.entries()) {
      cleanup.cancel();
      const node = itemRefs.current.get(id);
      if (node) {
        node.style.transition = "";
        node.style.transform = "";
        node.style.willChange = "";
      }
    }
    activeCleanupById.current.clear();
    prevTopByItemId.current = new Map();
  }, [cancelPendingFrame, options.resetKey]);

  useLayoutEffect(() => {
    cancelPendingFrame();

    // Pass 1: capture any in-flight translateY offset and reset transforms before layout reads.
    const visualTopByItemId = new Map<string, number>();
    for (const itemId of itemIds) {
      const node = itemRefs.current.get(itemId);
      if (!node) continue;
      if (activeCleanupById.current.has(itemId) || node.style.transform) {
        const prevTop = prevTopByItemId.current.get(itemId);
        if (prevTop !== undefined) {
          visualTopByItemId.set(itemId, prevTop + readCurrentTranslateY(node));
        }
        clearItemTransition(itemId, node);
      }
    }

    // Pass 2: measure true layout tops with clean transforms.
    const nextTopByItemId = new Map<string, number>();
    for (const itemId of itemIds) {
      const node = itemRefs.current.get(itemId);
      if (!node) continue;
      nextTopByItemId.set(itemId, readItemTopInParent(node));
    }

    if (reducedMotionPreferred()) {
      prevTopByItemId.current = nextTopByItemId;
      return;
    }

    // Pass 3: compute deltas and apply initial inverted transforms in one write batch.
    const moved: Array<{ itemId: string; node: T }> = [];
    if (prevTopByItemId.current.size > 0) {
      for (const itemId of itemIds) {
        const node = itemRefs.current.get(itemId);
        const nextTop = nextTopByItemId.get(itemId);
        const startTop = visualTopByItemId.get(itemId) ?? prevTopByItemId.current.get(itemId);
        if (!node || nextTop === undefined || startTop === undefined) continue;

        const deltaY = startTop - nextTop;
        if (Math.abs(deltaY) < 0.5) continue;

        node.style.transition = "none";
        node.style.transform = `translateY(${deltaY}px)`;
        node.style.willChange = "transform";
        moved.push({ itemId, node });
      }
    }

    if (moved.length > 0) {
      // Single reflow for the entire batch before scheduling the shared transition frame.
      void moved[0]!.node.getBoundingClientRect();
      pendingRafRef.current = window.requestAnimationFrame(() => {
        pendingRafRef.current = null;
        for (const { itemId, node } of moved) {
          const finish = (): void => {
            node.removeEventListener("transitionend", onEnd);
            window.clearTimeout(fallbackTimer);
            activeCleanupById.current.delete(itemId);
            node.style.transition = "";
            node.style.transform = "";
            node.style.willChange = "";
          };
          const onEnd = (event: TransitionEvent): void => {
            if (event.target !== node || event.propertyName !== "transform") return;
            finish();
          };
          const fallbackTimer = window.setTimeout(finish, TRANSITION_CLEANUP_FALLBACK_MS);
          activeCleanupById.current.set(itemId, {
            cancel: () => {
              node.removeEventListener("transitionend", onEnd);
              window.clearTimeout(fallbackTimer);
            },
          });
          node.style.transition = reorderTransition;
          node.style.transform = "translateY(0)";
          node.addEventListener("transitionend", onEnd);
        }
      });
    }

    prevTopByItemId.current = nextTopByItemId;
  }, [cancelPendingFrame, clearItemTransition, itemIds, reorderTransition]);

  useLayoutEffect(
    () => () => {
      cancelPendingFrame();
      for (const cleanup of activeCleanupById.current.values()) {
        cleanup.cancel();
      }
      activeCleanupById.current.clear();
    },
    [cancelPendingFrame],
  );

  const bindItemRef = useCallback(
    (itemId: string): ((node: T | null) => void) => {
      const existing = boundRefCallbacks.current.get(itemId);
      if (existing) return existing;
      const callback = (node: T | null): void => {
        if (!node) {
          itemRefs.current.delete(itemId);
          return;
        }
        itemRefs.current.set(itemId, node);
      };
      boundRefCallbacks.current.set(itemId, callback);
      return callback;
    },
    [],
  );

  const removeItem = useCallback(
    (itemId: string): void => {
      clearItemTransition(itemId, itemRefs.current.get(itemId));
      itemRefs.current.delete(itemId);
      boundRefCallbacks.current.delete(itemId);
      prevTopByItemId.current.delete(itemId);
    },
    [clearItemTransition],
  );

  return {
    bindItemRef,
    removeItem,
  };
}
