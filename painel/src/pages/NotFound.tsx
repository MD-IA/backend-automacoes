import { Link } from "react-router-dom";

export default function NotFound() {
  return (
    <div className="grid min-h-screen place-items-center p-4 text-center">
      <div>
        <p className="text-6xl font-bold text-brand-600">404</p>
        <p className="mt-2 text-slate-600">Página não encontrada</p>
        <Link to="/" className="mt-4 inline-block text-sm font-medium text-brand-600 hover:underline">
          Voltar ao início
        </Link>
      </div>
    </div>
  );
}
