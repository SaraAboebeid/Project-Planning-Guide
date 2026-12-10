import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import "leaflet/dist/leaflet.css";
import "./theme.css";
import "./theme-ab.css";
import "./i18n";
import Shell from "./Shell";
import Home from "./Home";
import NewDevWizard from "./NewDevWizard";
import RenovationWizard from "./RenovationWizard";
import Methods from "./portfolio/Methods";
import Reviews from "./portfolio/Reviews";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter>
      <Shell>
        <Routes>
          <Route path="/" element={<Home org="byggutveckling" />} />
          <Route path="/ab" element={<Home key="ab" org="ab" />} />
          <Route path="/ab/methods" element={<Methods />} />
          <Route path="/ab/reviews" element={<Reviews />} />
          <Route path="/new/:n" element={<NewDevWizard />} />
          <Route path="/renovate/:n" element={<RenovationWizard />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Shell>
    </BrowserRouter>
  </StrictMode>,
);
