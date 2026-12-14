import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import "./App.css";
import { RequireAuth } from "./RequireAuth";
import { Layout } from "./Layout";
import { LoginPage } from "./pages/LoginPage";
import { ResetPasswordPage } from "./pages/ResetPasswordPage";
import { OrdersPage } from "./pages/OrdersPage";
import { OrderDetailsPage } from "./pages/OrderDetailsPage";
import { UsersPage } from "./pages/UsersPage";
import { CarguesPage } from "./pages/CarguesPage";
import { ExportesPage } from "./pages/ExportesPage";
import { LevantamientoPage } from "./pages/LevantamientoPage";
import { SolCdsNuevosPage } from "./pages/SolCdsNuevosPage";
import { ComponentesAtPage } from "./pages/ComponentesAtPage";
import { ProgramacionPage } from "./pages/ProgramacionPage";
import { RegistroFotograficoPage } from "./pages/RegistroFotograficoPage";

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/reset-password" element={<ResetPasswordPage />} />
        <Route element={<RequireAuth />}>
          <Route element={<Layout />}>
            <Route path="/" element={<Navigate to="/orders" replace />} />
            <Route path="/orders" element={<OrdersPage />} />
            <Route path="/orders/:id" element={<OrderDetailsPage />} />
            <Route path="/levantamiento" element={<LevantamientoPage />} />
            <Route path="/sol-cds-nuevos" element={<SolCdsNuevosPage />} />
            <Route path="/componentes-at" element={<ComponentesAtPage />} />
            <Route path="/users" element={<UsersPage />} />
            <Route path="/cargues" element={<CarguesPage />} />
            <Route path="/exportes" element={<ExportesPage />} />
            <Route path="/programacion" element={<ProgramacionPage />} />
            <Route path="/registro-fotografico" element={<RegistroFotograficoPage />} />
          </Route>
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  );
}
