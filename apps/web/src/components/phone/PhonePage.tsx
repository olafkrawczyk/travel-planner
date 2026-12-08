import type { ReactNode } from "react";

export type PhonePageAction = {
  label: string;
  onClick?(): void;
  /** Id of a form to submit (the action renders as a submit button for it). */
  form?: string;
};

function BackIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="15 18 9 12 15 6" />
    </svg>
  );
}

/** Full-screen phone page pushed over the trip screen: sticky top bar
 *  (`‹ Back` — or `Cancel` when there is an action — · title · action) and a
 *  scrolling body padded for the safe areas. */
export function PhonePage({
  title,
  onBack,
  action,
  children,
}: {
  title: string;
  onBack(): void;
  action?: PhonePageAction;
  children: ReactNode;
}) {
  return (
    <div className="phone-page" role="dialog" aria-modal="true" aria-label={title}>
      <header className="phone-page-bar">
        <button type="button" className="phone-page-btn phone-page-back" onClick={onBack}>
          {action ? (
            "Cancel"
          ) : (
            <>
              <BackIcon />
              Back
            </>
          )}
        </button>
        <h1 className="phone-page-title">{title}</h1>
        {action ? (
          <button
            type={action.form ? "submit" : "button"}
            form={action.form}
            className="phone-page-btn phone-page-action"
            onClick={action.onClick}
          >
            {action.label}
          </button>
        ) : (
          <span className="phone-page-btn-spacer" aria-hidden="true" />
        )}
      </header>
      <div className="phone-page-body">{children}</div>
    </div>
  );
}
