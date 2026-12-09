import "./basePathInit";   // first: subfolder support for every request (utils/basePath.ts)
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import { loadSeCities } from "./config/countryNav";
import ErrorBoundary from "./components/ErrorBoundary";
import { BASE } from "./utils/basePath";
import "./index.css";

// Municipalities built on demand join the Sweden city list before first render
// (bounded wait: the app renders regardless if the backend is slow or down).
// A promise chain, not top-level await, which the es2020 build target rejects.
loadSeCities().finally(() => createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      <BrowserRouter basename={BASE || undefined}>
        <App />
      </BrowserRouter>
    </ErrorBoundary>
  </StrictMode>,
));
