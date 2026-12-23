import React from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { Button, Card, CardContent } from './ui';

interface ErrorBoundaryProps {
  resetKey: string;
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class PageErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, message: error.message || 'Unexpected display error' };
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false, message: '' });
    }
  }

  override render() {
    if (this.state.hasError) {
      return (
        <Card className="mx-auto mt-8 max-w-lg border-red-200">
          <CardContent className="space-y-3 text-center">
            <AlertTriangle className="mx-auto h-8 w-8 text-red-500" />
            <h3 className="text-sm font-bold text-slate-900">Unable to display this view</h3>
            <p className="text-xs text-slate-600">{this.state.message}</p>
            <Button
              size="sm"
              variant="outline"
              onClick={() => this.setState({ hasError: false, message: '' })}
            >
              <RotateCcw className="h-3.5 w-3.5" /> Retry View
            </Button>
          </CardContent>
        </Card>
      );
    }
    return this.props.children;
  }
}
