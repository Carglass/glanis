import { Component, type ComponentProps, type ComponentType, lazy, type ReactNode, Suspense, useState } from "react";

interface BoundaryProps {
  readonly resetKey?: string | number | undefined;
  readonly onRetry: () => void;
  readonly fallback: (retry: () => void) => ReactNode;
  readonly children: ReactNode;
}

interface BoundaryState {
  readonly failed: boolean;
  readonly resetKey: string | number | undefined;
}

/**
 * Contains failed dynamic-import chunk loads locally so an offline navigation or dialog open
 * never replaces the surrounding workspace, and resets the lazy loader on retry.
 */
class ChunkErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  override state: BoundaryState = { failed: false, resetKey: this.props.resetKey };

  static getDerivedStateFromError(): Partial<BoundaryState> {
    return { failed: true };
  }

  static getDerivedStateFromProps(props: BoundaryProps, state: BoundaryState): Partial<BoundaryState> | null {
    if (props.resetKey !== state.resetKey) {
      return { failed: false, resetKey: props.resetKey };
    }
    return null;
  }

  private readonly retry = () => {
    this.props.onRetry();
    this.setState({ failed: false });
  };

  override render() {
    if (this.state.failed) return this.props.fallback(this.retry);
    return this.props.children;
  }
}

// oxlint-disable-next-line typescript/no-explicit-any -- matches React.lazy's ComponentType<any> constraint
type AnyComponent = ComponentType<any>;

export interface RetryableLazy<T extends AnyComponent> {
  readonly preload: () => void;
  readonly getComponent: () => ComponentType<ComponentProps<T>>;
  readonly reset: () => void;
}

export function createRetryableLazy<T extends AnyComponent>(
  load: () => Promise<{ readonly default: T }>,
): RetryableLazy<T> {
  let current = lazy(load);
  return {
    preload: () => {
      void load().catch(() => undefined);
    },
    getComponent: () => current as ComponentType<ComponentProps<T>>,
    reset: () => {
      current = lazy(load);
    },
  };
}

export function LazyChunk<T extends AnyComponent>({
  chunk,
  props,
  loading,
  errorFallback,
  resetKey,
}: {
  readonly chunk: RetryableLazy<T>;
  readonly props: ComponentProps<T>;
  readonly loading: ReactNode;
  readonly errorFallback?: (retry: () => void) => ReactNode;
  readonly resetKey?: string | number | undefined;
}) {
  const [attempt, setAttempt] = useState(0);
  const Loaded = chunk.getComponent();
  const handleRetry = () => {
    chunk.reset();
    setAttempt((n) => n + 1);
  };
  return (
    <ChunkErrorBoundary
      resetKey={resetKey}
      onRetry={handleRetry}
      fallback={
        errorFallback ??
        ((retry) => (
          <div className="empty stack" role="alert">
            <p className="error">Could not load this view. Check your connection and try again.</p>
            <div className="row-actions" style={{ justifyContent: "center" }}>
              <button type="button" className="small" onClick={retry}>
                Try again
              </button>
              <button type="button" className="small" onClick={() => window.location.reload()}>
                Reload page
              </button>
            </div>
          </div>
        ))
      }
    >
      <Suspense fallback={loading}>
        {/* oxlint-disable-next-line react/static-components -- a new lazy component per retry is how a failed chunk is requested again */}
        <Loaded key={attempt} {...props} />
      </Suspense>
    </ChunkErrorBoundary>
  );
}
