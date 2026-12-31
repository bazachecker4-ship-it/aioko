import React, { useEffect, useRef, useState } from "react";

interface MobileBottomSheetProps {
  open: boolean;
  onClose: () => void;
  variant?: "drawer" | "modal";
  maxWidthClass?: string;
  children: React.ReactNode;
  ariaLabel?: string;
}

export const MobileBottomSheet: React.FC<MobileBottomSheetProps> = ({
  open,
  onClose,
  variant = "drawer",
  maxWidthClass = "sm:max-w-[440px]",
  children,
  ariaLabel,
}) => {
  const [dragOffsetY, setDragOffsetY] = useState(0);
  const startYRef = useRef<number | null>(null);
  const draggingRef = useRef(false);

  useEffect(() => {
    if (!open) {
      setDragOffsetY(0);
      startYRef.current = null;
      draggingRef.current = false;
    }
  }, [open]);

  if (!open) return null;

  const handleDragStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length !== 1) return;
    startYRef.current = e.touches[0].clientY;
    draggingRef.current = true;
  };

  const handleDragMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!draggingRef.current || startYRef.current === null || e.touches.length !== 1) return;
    const dy = e.touches[0].clientY - startYRef.current;
    if (dy > 0) {
      setDragOffsetY(Math.min(dy, 260));
    }
  };

  const handleDragEnd = () => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    startYRef.current = null;
    if (dragOffsetY > 72) {
      setDragOffsetY(0);
      onClose();
    } else {
      setDragOffsetY(0);
    }
  };

  const desktopContainerClass =
    variant === "modal"
      ? `sm:items-center sm:justify-center sm:p-4`
      : `sm:items-stretch sm:justify-end sm:p-0`;

  const panelClass =
    variant === "modal"
      ? `w-full ${maxWidthClass} rounded-t-3xl sm:rounded-2xl max-h-[86dvh] sm:max-h-[88dvh]`
      : `w-full ${maxWidthClass} rounded-t-3xl sm:rounded-none max-h-[86dvh] sm:max-h-dvh sm:h-full`;

  return (
    <div
      className={`fixed inset-0 z-50 flex items-end justify-center bg-black/55 backdrop-blur-sm ${desktopContainerClass}`}
      style={{ paddingBottom: "var(--keyboard-inset, 0px)" }}
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
    >
      <div
        className={`relative flex flex-col overflow-hidden border-t border-white/15 bg-zinc-950/92 text-white shadow-2xl backdrop-blur-2xl sm:border-t-0 ${
          variant === "drawer" ? "sm:border-l sm:border-white/12" : "sm:border sm:border-white/15"
        } ${panelClass}`}
        style={{
          transform: dragOffsetY > 0 ? `translate3d(0, ${dragOffsetY}px, 0)` : undefined,
          transition: draggingRef.current ? "none" : "transform 180ms cubic-bezier(0.22, 1, 0.36, 1)",
          paddingBottom: "max(8px, env(safe-area-inset-bottom))",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="flex shrink-0 cursor-grab touch-none items-center justify-center py-2.5 sm:hidden"
          onTouchStart={handleDragStart}
          onTouchMove={handleDragMove}
          onTouchEnd={handleDragEnd}
          onTouchCancel={handleDragEnd}
          aria-hidden="true"
        >
          <span className="h-1 w-10 rounded-full bg-white/25" />
        </div>
        {children}
      </div>
    </div>
  );
};
