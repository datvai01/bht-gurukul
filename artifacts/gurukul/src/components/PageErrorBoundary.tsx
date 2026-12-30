import { Component, type ErrorInfo, type ReactNode } from "react";

/** If a page breaks, explain it instead of leaving the screen blank. */
export class PageErrorBoundary extends Component<{ children: ReactNode }, { broken: boolean }> {
  state = { broken: false };

  static getDerivedStateFromError() {
    return { broken: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(error, info.componentStack);
  }

  render() {
    if (!this.state.broken) return this.props.children;
    return (
      <div role="alert" className="min-h-screen flex flex-col items-center justify-center gap-4 p-6 text-center">
        <h1 className="text-xl font-bold text-secondary">This page could not be shown</h1>
        <p className="max-w-md text-sm text-muted-foreground">
          Something unexpected went wrong. Anything you had not saved may be lost. Refresh the page and try again. If it keeps happening, contact the Gurukul office.
        </p>
        <button type="button" onClick={() => window.location.reload()} className="rounded-xl bg-primary px-5 py-2 text-sm font-semibold text-white">
          Refresh the page
        </button>
      </div>
    );
  }
}
