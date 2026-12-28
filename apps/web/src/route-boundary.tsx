import { Component, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Notice } from "./components";

/** A failed route download must leave navigation and session recovery available. */
export class RouteBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return <main className="state-page"><h1>Не вдалося відкрити сторінку</h1><Notice kind="error">Перевірте з’єднання та спробуйте перезавантажити сторінку. Незбережені поля після перезавантаження потрібно буде ввести заново.</Notice><div className="session-actions"><button type="button" className="button button-primary" onClick={() => window.location.reload()}>Перезавантажити сторінку</button><Link className="button button-secondary" to="/">На головну</Link></div></main>;
  }
}
