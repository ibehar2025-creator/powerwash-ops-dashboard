import type { SigningInbox } from "../lib/useSigningInbox";

export function SigningReminders({ inbox }: { inbox: SigningInbox }) {
  return (
    <>
      {inbox.pending.map((item) => (
        <button
          key={item.doc}
          className="mb-2 block w-full rounded-lg border border-amber-300 bg-amber-50 p-3 text-left text-sm text-amber-950"
          onClick={() => {
            inbox.select(item.doc);
            inbox.setOpen(false);
          }}
        >
          <strong className="block">Signature required · {item.title}</strong>
          <span className="text-xs">
            Version {item.version} · Read and sign
          </span>
        </button>
      ))}
    </>
  );
}
