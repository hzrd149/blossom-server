import { useMutation, useQueryClient } from "@tanstack/react-query";
import { normalizeToPubkey } from "applesauce-core/helpers";
import { type FormEvent, type ReactNode, useRef, useState } from "react";
import {
  BAN_CATEGORIES,
  type BanBlobResultDto,
  type BanCategory,
  type BanPubkeyResultDto,
  type BlobModerationStatus,
  isBanCategory,
  parseBlobRef,
} from "../../contracts/moderation.ts";
import { adminApi } from "../api/client.ts";
import { adminQueryKeys } from "../api/queries.ts";
import { Link } from "../router.tsx";
import { ConfirmButton, ErrorAlert, HashLink } from "./ui.tsx";
import { useToast } from "./toasts.tsx";
import { safeNpub, UserBadge } from "./user.tsx";

export const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? "" : "s"}`;

/** Skipped blobs listed in the ban result panel; the response holds up to 500. */
const SKIPPED_ROWS = 50;
/** Owner badges per listed blob before "and N more". */
const ROW_OWNERS = 5;

/** Parse an npub, nprofile, or hex pubkey; null when invalid. */
export function parsePubkeyInput(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const pubkey = normalizeToPubkey(trimmed);
    return pubkey && /^[0-9a-f]{64}$/.test(pubkey) ? pubkey : null;
  } catch {
    return null;
  }
}

/** Default ban category for a report type: the type when it is a category, else "other". */
export function categoryForReport(
  type: string | null | undefined,
): BanCategory {
  return isBanCategory(type) ? type : "other";
}

export function CategorySelect(
  { value, onChange, allowNone, id, className = "select w-full", label }: {
    value: string;
    onChange: (value: string) => void;
    allowNone?: string;
    id?: string;
    className?: string;
    /** aria-label, for selects without a visible label. */
    label?: string;
  },
) {
  return (
    <select
      id={id}
      aria-label={label}
      className={className}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    >
      {allowNone !== undefined && <option value="">{allowNone}</option>}
      {BAN_CATEGORIES.map((category) => (
        <option key={category} value={category}>{category}</option>
      ))}
    </select>
  );
}

/** Button that opens a modal form. `children` receives a close() callback. */
function DialogButton(
  { label, className, disabled, title, children }: {
    label: ReactNode;
    className: string;
    disabled?: boolean;
    title: string;
    children: (close: () => void) => ReactNode;
  },
) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const close = () => dialog.current?.close();
  return (
    <>
      <button
        type="button"
        className={className}
        disabled={disabled}
        onClick={() => {
          setOpen(true);
          dialog.current?.showModal();
        }}
      >
        {label}
      </button>
      <dialog ref={dialog} className="modal" onClose={() => setOpen(false)}>
        <div className="modal-box">
          <h3 className="text-lg font-semibold">{title}</h3>
          {open && children(close)}
        </div>
        <form method="dialog" className="modal-backdrop">
          <button type="submit" aria-label="Close">close</button>
        </form>
      </dialog>
    </>
  );
}

function Field(
  { label, hint, children }: {
    label: string;
    hint?: ReactNode;
    children: ReactNode;
  },
) {
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span className="text-base-content/70">{label}</span>
      {children}
      {hint && <span className="text-xs text-base-content/60">{hint}</span>}
    </label>
  );
}

/** Summary of a completed user ban: the toast, or the headline of the result panel. */
function banUserMessage(
  content: "keep" | "remove" | "ban",
  result: BanPubkeyResultDto,
): string {
  if (content === "remove") {
    return `User banned. ${
      plural(result.deleted.length, "stored blob")
    } deleted. Reports retained.`;
  }
  if (content === "ban") {
    return `User banned. ${
      plural(result.banned.length, "blob")
    } taken offline; files and reports retained.`;
  }
  return "User banned. Existing content was kept available.";
}

/**
 * Replaces the ban form when the scope left content available, so the admin can check the
 * owners of what stayed online. Links open in new tabs to keep this list open.
 */
function BanUserResult(
  { result, content, widen, close }: {
    result: BanPubkeyResultDto;
    content: "ban" | "remove";
    /** Re-run the same ban with scope `all`; omitted when it already used that scope or would reach nothing more. */
    widen?: () => Promise<unknown>;
    close: () => void;
  },
) {
  const count = result.skippedCount;
  const newTab = { target: "_blank", rel: "noreferrer" } as const;
  return (
    <div className="mt-3 flex flex-col gap-3">
      <p className="text-sm font-semibold">{banUserMessage(content, result)}</p>
      <div role="alert" className="alert alert-warning alert-soft text-sm">
        <span>
          {plural(count, "shared blob")} {count === 1 ? "was" : "were"}{" "}
          left available.
        </span>
      </div>
      <ul className="divide-y divide-base-300">
        {result.skipped.slice(0, SKIPPED_ROWS).map((blob) => (
          <li
            key={blob.sha256}
            className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm"
          >
            <HashLink hash={blob.sha256} newTab />
            {blob.thumbnailOf && (
              <span className="text-base-content/60">
                thumbnail of <HashLink hash={blob.thumbnailOf} newTab />
              </span>
            )}
            <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
              {blob.owners.length === 0 && (
                <span className="text-base-content/60">no owner</span>
              )}
              {blob.owners.slice(0, ROW_OWNERS).map((owner) => (
                <span key={owner} className="flex items-center gap-1">
                  <Link
                    to={`/users/${owner}`}
                    className="hover:underline"
                    {...newTab}
                  >
                    <UserBadge pubkey={owner} />
                  </Link>
                  {owner === result.pubkey && (
                    <span className="badge badge-ghost badge-sm">banned</span>
                  )}
                </span>
              ))}
              {blob.owners.length > ROW_OWNERS && (
                <span className="text-base-content/60">
                  and {blob.owners.length - ROW_OWNERS} more
                </span>
              )}
            </span>
          </li>
        ))}
      </ul>
      <p className="text-xs text-base-content/60">
        {count > SKIPPED_ROWS && `Showing the first ${SKIPPED_ROWS}. `}
        Preserved thumbnails stay available in every scope: ban or delete them
        from their blob page.
      </p>
      <div className="modal-action mt-0">
        <button type="button" className="btn btn-ghost" onClick={close}>
          Close
        </button>
        {widen && (
          <ConfirmButton
            title="Include shared blobs?"
            description={content === "remove"
              ? "Permanently deletes the shared blobs for every owner, including owners who are not banned. This cannot be undone. Reports are retained."
              : "Takes the shared blobs offline for every owner, including owners who are not banned. Files and reports are retained."}
            confirmLabel="Include shared blobs"
            onConfirm={widen}
          >
            Include shared blobs
          </ConfirmButton>
        )}
      </div>
    </div>
  );
}

function BanUserForm(
  { pubkey: fixed, close, onBanned }: {
    pubkey?: string;
    close: () => void;
    onBanned?: () => void;
  },
) {
  const notify = useToast();
  const queryClient = useQueryClient();
  const [input, setInput] = useState(fixed ? safeNpub(fixed) ?? fixed : "");
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  const [content, setContent] = useState<"keep" | "remove" | "ban">("ban");
  const [scope, setScope] = useState<"unique" | "all">("unique");
  // The finished ban while its result replaces the form.
  const [result, setResult] = useState<
    {
      outcome: BanPubkeyResultDto;
      scope: "unique" | "all";
    } | null
  >(null);
  const pubkey = parsePubkeyInput(input);
  const ban = useMutation({
    // The variable is the scope: "Include shared blobs" re-runs the same ban with `all`.
    mutationFn: (nextScope: "unique" | "all") =>
      adminApi.banPubkey({
        pubkey: pubkey!,
        reason: reason ? reason as BanCategory : null,
        note,
        content,
        scope: nextScope,
      }),
    onSuccess: (outcome, nextScope) => {
      onBanned?.();
      // Content the scope left available stays listed for review instead of closing.
      if (outcome.skippedCount > 0) setResult({ outcome, scope: nextScope });
      else {
        notify(banUserMessage(content, outcome));
        close();
      }
    },
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: adminQueryKeys.all }),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (pubkey) ban.mutate(scope);
  };
  if (result && content !== "keep") {
    // Scope `all` only adds the skipped blobs the user owns; owned rows are listed first.
    const widenShared = result.scope === "unique" &&
      result.outcome.skipped.some((blob) => blob.owned);
    return (
      <BanUserResult
        result={result.outcome}
        content={content}
        widen={widenShared ? () => ban.mutateAsync("all") : undefined}
        close={close}
      />
    );
  }
  return (
    <form onSubmit={submit} className="mt-3 flex flex-col gap-3">
      <Field
        label="Pubkey"
        hint={input && !pubkey
          ? "Enter an npub or 64-character hex key."
          : undefined}
      >
        <input
          className={`input w-full font-mono ${
            input && !pubkey ? "input-error" : ""
          }`}
          value={input}
          readOnly={!!fixed}
          placeholder="npub1… or hex"
          onChange={(e) => setInput(e.target.value)}
          autoFocus={!fixed}
        />
      </Field>
      <Field label="Reason (optional)">
        <CategorySelect
          value={reason}
          onChange={setReason}
          allowNone="No reason"
        />
      </Field>
      <Field label="Note (admins only, never shared)">
        <input
          className="input w-full"
          value={note}
          maxLength={1000}
          onChange={(e) => setNote(e.target.value)}
        />
      </Field>
      <Field
        label="Existing content"
        hint="The user cannot upload, mirror, or report regardless of the content action."
      >
        <select
          className="select w-full"
          value={content}
          onChange={(event) => setContent(event.target.value as typeof content)}
        >
          <option value="keep">Keep — leave content available</option>
          <option value="ban">Ban — retain files, take content offline</option>
          <option value="remove">Remove — permanently delete content</option>
        </select>
      </Field>
      {content !== "keep" && (
        <Field
          label="Ownership scope"
          hint={scope === "all"
            ? "Includes shared blobs: every owner loses access to affected content."
            : "Shared blobs and thumbnails used by other owners are left available. Any Nostr key can make a blob shared by re-uploading it."}
        >
          <select
            className="select w-full"
            value={scope}
            onChange={(event) => setScope(event.target.value as typeof scope)}
          >
            <option value="unique">Uniquely owned blobs</option>
            <option value="all">All owned blobs (including shared)</option>
          </select>
        </Field>
      )}
      {content === "ban" && (
        <p className="text-sm text-base-content/70">
          Stored files, ownership, and reports are retained. Review, unban, or
          delete files in Moderation → Banned blobs. Unbanning the user does not
          lift blob bans. Public S3/CDN origins and existing cached copies must
          be restricted or purged separately.
        </p>
      )}
      {content === "remove" && (
        <p className="text-sm text-error">
          Selected files are permanently deleted for every owner. This cannot be
          undone. Reports are retained.
        </p>
      )}
      <ErrorAlert error={ban.error} title="User was not banned" />
      <div className="modal-action mt-0">
        <button type="button" className="btn btn-ghost" onClick={close}>
          Cancel
        </button>
        <button
          type="submit"
          className="btn btn-error"
          disabled={!pubkey || ban.isPending}
        >
          {ban.isPending && (
            <span className="loading loading-spinner loading-xs" />
          )}
          Ban user
        </button>
      </div>
    </form>
  );
}

export function BanUserButton(
  {
    pubkey,
    className = "btn btn-error btn-outline",
    label = "Ban user",
    onBanned,
  }: {
    pubkey?: string;
    className?: string;
    label?: ReactNode;
    onBanned?: () => void;
  },
) {
  return (
    <DialogButton label={label} className={className} title="Ban user">
      {(close) => (
        <BanUserForm pubkey={pubkey} close={close} onBanned={onBanned} />
      )}
    </DialogButton>
  );
}

export function banBlobMessage(result: BanBlobResultDto): string {
  const related = result.banned.length - 1;
  return `Blob banned${
    related > 0 ? ` with ${plural(related, "related blob")}` : ""
  }. Files and reports retained; content is offline.`;
}

function BanBlobForm(
  { sha256: fixed, defaultCategory, close, onBanned, submit: customSubmit }: {
    sha256?: string;
    defaultCategory?: BanCategory;
    close: () => void;
    onBanned?: () => void;
    submit?: (
      input: { category: BanCategory; note: string },
    ) => Promise<string>;
  },
) {
  const notify = useToast();
  const queryClient = useQueryClient();
  const [input, setInput] = useState(fixed ?? "");
  const [category, setCategory] = useState<string>(defaultCategory ?? "other");
  const [note, setNote] = useState("");
  const sha256 = fixed ?? parseBlobRef(input);
  const ban = useMutation({
    mutationFn: async () => {
      if (customSubmit) {
        return await customSubmit({
          category: category as BanCategory,
          note,
        });
      }
      return banBlobMessage(
        await adminApi.banBlob({
          sha256: sha256!,
          category: category as BanCategory,
          note,
        }),
      );
    },
    onSuccess: (message) => {
      notify(message);
      onBanned?.();
      close();
    },
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: adminQueryKeys.all }),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (sha256 || customSubmit) ban.mutate();
  };
  return (
    <form onSubmit={submit} className="mt-3 flex flex-col gap-3">
      {!customSubmit && (
        <Field
          label="Blob"
          hint={input && !sha256
            ? "Enter a SHA-256 or a blob URL."
            : sha256 && sha256 !== input.trim().toLowerCase()
            ? <span className="font-mono break-all">{sha256}</span>
            : undefined}
        >
          <input
            className={`input w-full font-mono ${
              input && !sha256 ? "input-error" : ""
            }`}
            value={input}
            readOnly={!!fixed}
            placeholder="SHA-256 or https://…/<sha256>.png"
            onChange={(e) => setInput(e.target.value)}
            autoFocus={!fixed}
          />
        </Field>
      )}
      <Field
        label="Category"
        hint="Published with the ban when publishing is enabled."
      >
        <CategorySelect value={category} onChange={setCategory} />
      </Field>
      <Field label="Note (admins only, never published)">
        <input
          className="input w-full"
          value={note}
          maxLength={1000}
          onChange={(e) => setNote(e.target.value)}
        />
      </Field>
      <p className="text-sm text-base-content/80">
        The blob is taken offline for all owners, together with its optimized
        derivative, original, and thumbnails, which are banned too. Files and
        reports are retained. Delete stored files explicitly in Moderation. The
        hash can no longer be uploaded or mirrored. Public S3/CDN origins and
        existing cached copies must be restricted or purged separately.
      </p>
      <ErrorAlert error={ban.error} title="Blob was not banned" />
      <div className="modal-action mt-0">
        <button type="button" className="btn btn-ghost" onClick={close}>
          Cancel
        </button>
        <button
          type="submit"
          className="btn btn-error"
          disabled={(!sha256 && !customSubmit) || ban.isPending}
        >
          {ban.isPending && (
            <span className="loading loading-spinner loading-xs" />
          )}
          Ban blob
        </button>
      </div>
    </form>
  );
}

/**
 * Ban a blob. Without `sha256` the form asks for a hash or blob URL. With `submit`, the form
 * collects only category and note and delegates (e.g. to report ban actions); it returns the toast text.
 */
export function BanBlobButton(
  {
    sha256,
    defaultCategory,
    className = "btn btn-error btn-outline",
    label = "Ban blob",
    title = "Ban blob",
    disabled,
    onBanned,
    submit,
  }: {
    sha256?: string;
    defaultCategory?: BanCategory;
    className?: string;
    label?: ReactNode;
    title?: string;
    disabled?: boolean;
    onBanned?: () => void;
    submit?: (
      input: { category: BanCategory; note: string },
    ) => Promise<string>;
  },
) {
  return (
    <DialogButton
      label={label}
      className={className}
      title={title}
      disabled={disabled}
    >
      {(close) => (
        <BanBlobForm
          sha256={sha256}
          defaultCategory={defaultCategory}
          close={close}
          onBanned={onBanned}
          submit={submit}
        />
      )}
    </DialogButton>
  );
}

/** Badge for a blob's local ban. */
export function ModerationBadges({ status }: { status: BlobModerationStatus }) {
  return status.ban
    ? <span className="badge badge-error">Banned: {status.ban.category}</span>
    : null;
}
