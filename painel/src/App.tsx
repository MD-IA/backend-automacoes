import { Route, Routes } from "react-router-dom";
import ProtectedRoute from "./components/ProtectedRoute";
import AdminAutomacoes from "./pages/AdminAutomacoes";
import AdminProntuarios from "./pages/AdminProntuarios";
import Auth from "./pages/Auth";
import Busca from "./pages/Busca";
import ContaAutomacoes from "./pages/ContaAutomacoes";
import ExecucaoDetalhe from "./pages/ExecucaoDetalhe";
import Execucoes from "./pages/Execucoes";
import Home from "./pages/Home";
import NotFound from "./pages/NotFound";

export default function App() {
  return (
    <Routes>
      <Route path="/auth" element={<Auth />} />
      <Route path="/" element={<ProtectedRoute><Home /></ProtectedRoute>} />
      <Route path="/admin/automacoes" element={<ProtectedRoute><AdminAutomacoes /></ProtectedRoute>} />
      <Route path="/admin/prontuarios" element={<ProtectedRoute><AdminProntuarios /></ProtectedRoute>} />
      <Route path="/execucoes" element={<ProtectedRoute><Execucoes /></ProtectedRoute>} />
      <Route path="/execucoes/:id" element={<ProtectedRoute><ExecucaoDetalhe /></ProtectedRoute>} />
      <Route path="/busca" element={<ProtectedRoute><Busca /></ProtectedRoute>} />
      <Route path="/automacoes/:contaId" element={<ContaAutomacoes />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
