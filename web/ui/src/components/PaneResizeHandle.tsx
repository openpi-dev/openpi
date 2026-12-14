import { useRef } from "react";
import { useTranslation } from "react-i18next";

interface PaneResizeHandleProps {
  side: "left" | "right";
  value: number;
  min: number;
  max: number;
  defaultValue: number;
  collapseThreshold?: number;
  onCollapse?: () => void;
  onExpandPastMax?: () => void;
  onChange: (value: number) => void;
  onReset?: () => void;
  onCancelDrag?: () => void;
  onDraggingChange: (dragging: boolean) => void;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function PaneResizeHandle({
  side,
  value,
  min,
  max,
  defaultValue,
  collapseThreshold,
  onCollapse,
  onExpandPastMax,
  onChange,
  onReset,
  onCancelDrag,
  onDraggingChange,
}: PaneResizeHandleProps) {
  const { t } = useTranslation();
  const drag = useRef<{
    pointerId: number;
    startX: number;
    startValue: number;
    started: boolean;
  } | null>(null);

  const finishDrag = (element: HTMLElement, pointerId: number) => {
    if (drag.current?.pointerId !== pointerId) return;
    drag.current = null;
    if (element.hasPointerCapture(pointerId))
      element.releasePointerCapture(pointerId);
    onDraggingChange(false);
  };

  const update = (next: number) => onChange(clamp(next, min, max));
  const reset = onReset ?? (() => update(defaultValue));
  const cancel = (startValue: number) => {
    if (onCancelDrag) onCancelDrag();
    else update(startValue);
  };

  return (
    <hr
      className={`pane-resizer ${side}`}
      tabIndex={0}
      aria-label={t(side === "left" ? "resizeSidebar" : "resizeWorkbar")}
      aria-orientation="vertical"
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      data-pane-resizer={side}
      onKeyDown={(event) => {
        if (event.key === "Escape" && drag.current) {
          event.preventDefault();
          event.stopPropagation();
          const current = drag.current;
          if (current.started) cancel(current.startValue);
          finishDrag(event.currentTarget, current.pointerId);
          return;
        }
        let next: number;
        switch (event.key) {
          case "ArrowLeft":
          case "ArrowRight": {
            const direction = event.key === "ArrowRight" ? 1 : -1;
            next = value + direction * (side === "left" ? 16 : -16);
            break;
          }
          case "Home":
            next = min;
            break;
          case "End":
            next = max;
            break;
          case "Enter":
            event.preventDefault();
            reset();
            return;
          default:
            return;
        }
        event.preventDefault();
        update(next);
      }}
      onDoubleClick={reset}
      onPointerDown={(event) => {
        if (event.button !== 0 || drag.current) return;
        event.preventDefault();
        event.currentTarget.focus({ preventScroll: true });
        drag.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startValue: value,
          started: false,
        };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        const current = drag.current;
        if (!current || current.pointerId !== event.pointerId) return;
        const delta = event.clientX - current.startX;
        if (!current.started) {
          if (Math.abs(delta) < 4) return;
          current.started = true;
          onDraggingChange(true);
        }
        const next = current.startValue + (side === "left" ? delta : -delta);
        if (onExpandPastMax && next >= max + 48) {
          finishDrag(event.currentTarget, event.pointerId);
          onExpandPastMax();
          return;
        }
        if (
          onCollapse &&
          collapseThreshold !== undefined &&
          next <= collapseThreshold
        ) {
          finishDrag(event.currentTarget, event.pointerId);
          onCollapse();
          return;
        }
        update(next);
      }}
      onPointerUp={(event) => finishDrag(event.currentTarget, event.pointerId)}
      onPointerCancel={(event) => {
        if (drag.current?.pointerId !== event.pointerId) return;
        if (drag.current.started) cancel(drag.current.startValue);
        finishDrag(event.currentTarget, event.pointerId);
      }}
      onLostPointerCapture={() => {
        if (!drag.current) return;
        drag.current = null;
        onDraggingChange(false);
      }}
    />
  );
}
