import { X } from "lucide-react";

export function NavigationBrand({ onClose }: { onClose?: () => void }) {
  return (
    <div className={`mb-4 flex shrink-0 items-center rounded-lg bg-ink pl-3 text-white ${onClose ? "" : "pr-3"}`}>
      <div className="min-w-0 flex-1 py-3 [container-type:inline-size]">
        <p className="whitespace-nowrap text-base font-bold tracking-tight [font-size:min(1.25rem,8cqi)]">
          The Powerwashing Pros
        </p>
      </div>
      {onClose && (
        <button
          className="grid h-11 w-11 shrink-0 place-items-center rounded-lg hover:bg-white/10"
          onClick={onClose}
          aria-label="Close navigation"
        >
          <X size={18} />
        </button>
      )}
    </div>
  );
}
