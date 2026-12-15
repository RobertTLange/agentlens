import { useListReorderAnimation } from "./useListReorderAnimation.js";

const SESSION_REORDER_TRANSITION = "transform 240ms cubic-bezier(0.2, 0.9, 0.2, 1)";

export interface TraceRowReorderAnimation {
  bindTraceRowRef: (traceId: string) => (node: HTMLDivElement | null) => void;
  removeTraceRow: (traceId: string) => void;
}

export function useTraceRowReorderAnimation(traceIds: string[]): TraceRowReorderAnimation {
  const { bindItemRef, removeItem } = useListReorderAnimation<HTMLDivElement>(traceIds, {
    reorderTransition: SESSION_REORDER_TRANSITION,
  });

  return {
    bindTraceRowRef: bindItemRef,
    removeTraceRow: removeItem,
  };
}
