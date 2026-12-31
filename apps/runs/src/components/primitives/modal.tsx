// `Modal`.
// Added with `shadcn add dialog` (shadcn 4.23.1, new-york; Radix Dialog underneath), then restyled
// flat: panel fill, hairline border, 6px radius, no shadow, no blur, no open animation. Radix gives
// the focus trap, `aria-labelledby` and Esc closing. Radix returns focus only to its own
// Dialog.Trigger, and a controlled Modal has none, so the Modal remembers what held focus when it
// opened (the `⌘K` input, `+ Add folder` ...) and focuses it again on close.
// The panel is centered by layout (inset-0 and auto margins), not by translate(-50%), so its
// hairlines land on whole pixels instead of blurring across two rows.
// `bare` is for the search palette: no header row (the title is for screen readers only), no
// padding, no dimming backdrop so the canvas behind stays readable, and the panel sits high in the
// window rather than centered.

import { Dialog as DialogPrimitive } from 'radix-ui'
import { useRef, type ReactNode } from 'react'

import { cn } from '@/lib/utils'

export interface ModalProps {
  readonly open: boolean;
  readonly title: string;
  readonly description?: string;
  readonly width?: 'sm' | 'md' | 'lg' | 'full'; // 400px | 540px | 640px | most of the window, in both directions
  readonly closeOnBackdrop?: boolean; // default true
  readonly onOpenChange: (open: boolean) => void;
  readonly children: ReactNode;
  readonly footer?: ReactNode;
  readonly bare?: boolean; // the caller draws everything inside the panel
}

const WIDTH: Record<NonNullable<ModalProps['width']>, string> = {
  sm: 'w-[400px]',
  md: 'w-[540px]',
  lg: 'w-[640px]',
  full: 'h-[calc(100vh-48px)] max-h-none w-[1400px]',
}

export function Modal({
  open,
  title,
  description,
  width = 'md',
  closeOnBackdrop = true,
  onOpenChange,
  children,
  footer,
  bare = false,
}: ModalProps) {
  const describedBy = description === undefined ? { 'aria-describedby': undefined } : {}
  // Read the opener while rendering the open: by the time Radix's onOpenAutoFocus runs, an
  // autoFocus field inside the Modal already holds focus.
  const opener = useRef<HTMLElement | null>(null)
  const wasOpen = useRef(false)
  if (open !== wasOpen.current) {
    wasOpen.current = open
    if (open) {
      const held = document.activeElement
      opener.current = held instanceof HTMLElement && held !== document.body ? held : null
    }
  }

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          data-slot="modal-backdrop"
          className={cn('fixed inset-0 z-50', bare ? 'bg-transparent' : 'bg-[var(--rx-backdrop)]')}
        />
        <DialogPrimitive.Content
          data-slot="modal"
          data-width={width}
          data-bare={bare || undefined}
          aria-modal="true"
          {...describedBy}
          onCloseAutoFocus={(event) => {
            const target = opener.current
            opener.current = null
            if (target?.isConnected === true) {
              event.preventDefault()
              target.focus()
            }
          }}
          onPointerDownOutside={(event) => {
            if (!closeOnBackdrop) event.preventDefault()
          }}
          className={cn(
            'fixed z-50 flex h-fit flex-col',
            bare ? 'inset-x-0 top-[12vh] mx-auto max-h-[70vh] max-w-[90vw]' : 'inset-0 m-auto max-h-[80vh] max-w-[calc(100vw-32px)]',
            'rounded-md border border-rx-border bg-rx-panel text-rx-fg outline-none',
            WIDTH[width],
          )}
        >
          {bare ? (
            <>
              <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
              {children}
            </>
          ) : (
            <>
          <div className="flex shrink-0 items-start gap-[var(--rx-space-md)] px-[var(--rx-space-lg)] pt-[var(--rx-space-lg)]">
            <div className="flex min-w-0 flex-1 flex-col gap-[var(--rx-space-xs)]">
              <DialogPrimitive.Title className="m-0 font-sans text-body font-semibold text-rx-fg">{title}</DialogPrimitive.Title>
              {description !== undefined ? (
                <DialogPrimitive.Description className="m-0 font-sans text-body text-rx-dim">
                  {description}
                </DialogPrimitive.Description>
              ) : null}
            </div>
            <DialogPrimitive.Close
              data-slot="modal-close"
              aria-label="Close"
              className={cn(
                '-mt-1 -mr-1.5 inline-flex size-[22px] shrink-0 cursor-default items-center justify-center rounded-sm',
                'font-mono text-body leading-none text-rx-dim hover:text-rx-fg',
                'focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-1 focus-visible:outline-rx-focus',
              )}
            >
              <span aria-hidden="true">×</span>
            </DialogPrimitive.Close>
          </div>
          <div className="min-h-0 flex-1 overflow-auto px-[var(--rx-space-lg)] py-[var(--rx-space-md)]">{children}</div>
          {footer !== undefined ? (
            <div
              data-slot="modal-footer"
              className="flex shrink-0 justify-end gap-[var(--rx-space-sm)] px-[var(--rx-space-lg)] pb-[var(--rx-space-lg)]"
            >
              {footer}
            </div>
          ) : null}
            </>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

/** The error state: a red banner the caller puts above the footer when a confirm fails. */
export function ModalErrorBanner({ children }: { readonly children: ReactNode }) {
  return (
    <div
      role="alert"
      data-slot="modal-error"
      className="mt-[var(--rx-space-md)] rounded-sm border border-bad px-[var(--rx-space-sm)] py-[var(--rx-space-xs)] font-sans text-body text-bad"
    >
      {children}
    </div>
  )
}
