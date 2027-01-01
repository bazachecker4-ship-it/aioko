import { Component, type ErrorInfo, type ReactNode } from "react";

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = {
    hasError: false,
    message: "",
  };

  static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      message: error.message || "Произошла ошибка приложения.",
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("App ErrorBoundary caught:", error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          className="fixed inset-0 bg-black text-white flex flex-col items-center justify-center px-6 text-center gap-4"
          style={{ backgroundColor: "#000000", color: "#f8fafc" }}
        >
          <p className="text-sm font-mono text-white/80">Сбой интерфейса</p>
          <p className="text-xs text-white/55 max-w-sm break-words">
            {this.state.message}
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="px-4 py-2 text-xs font-medium text-white border border-white/25 hover:border-white/50 transition-colors"
          >
            Перезагрузить
          </button>
        </div>
      );
    }

    return this.props.children;
  }
}
