import { Component, type ErrorInfo, type ReactNode } from 'react';
import { ErrorBox } from './ErrorBox.js';

export interface ErrorBoundaryProps {
  children: ReactNode;
  title?: string;
  fallback?: (error: unknown, reset: () => void) => ReactNode;
  resetKeys?: unknown[];
}

interface ErrorBoundaryState {
  error: unknown;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error('Render error caught by ErrorBoundary', error, info);
  }

  componentDidUpdate(prev: ErrorBoundaryProps): void {
    if (this.state.error != null && !sameKeys(prev.resetKeys, this.props.resetKeys)) {
      this.reset();
    }
  }

  reset = (): void => {
    this.setState({ error: null });
  };

  render(): ReactNode {
    const { error } = this.state;
    if (error != null) {
      const { fallback, title } = this.props;
      if (fallback) return fallback(error, this.reset);
      return (
        <ErrorBox
          error={error}
          title={title ?? 'Something went wrong rendering this view'}
          onRetry={this.reset}
        />
      );
    }
    return this.props.children;
  }
}

function sameKeys(a?: unknown[], b?: unknown[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => Object.is(v, b[i]));
}
