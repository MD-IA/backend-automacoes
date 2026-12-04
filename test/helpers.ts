import type { FetchContext, HttpClient, HttpRequest, HttpResponse, RawBatch } from '../src/types.js';
import { silentLogger } from '../src/logger.js';

export type Handler = (req: HttpRequest, n: number) => HttpResponse | Promise<HttpResponse>;

export class FakeHttp implements HttpClient {
  calls: HttpRequest[] = [];
  constructor(private readonly handler: Handler) {}
  async request(req: HttpRequest): Promise<HttpResponse> {
    this.calls.push(req);
    return this.handler(req, this.calls.length);
  }
}

export const ok = (json: unknown): HttpResponse => ({ status: 200, json });

export function ctx(http: HttpClient, extra: Partial<FetchContext> = {}): FetchContext & { failures: string[] } {
  const failures: string[] = [];
  return { token: 'TOKEN', http, log: silentLogger, onPartialFailure: (l) => failures.push(l), failures, ...extra };
}

export async function collect(gen: AsyncGenerator<RawBatch>): Promise<RawBatch[]> {
  const out: RawBatch[] = [];
  for await (const b of gen) out.push(b);
  return out;
}

/** Gera N pacientes sintéticos do Feegow. */
export const feegowPatients = (n: number, from = 1) =>
  Array.from({ length: n }, (_, i) => ({ patient_id: from + i, nome: `Paciente ${from + i}`, celular: '(11) 90000-0000', sexo_id: 1, nascimento: '1990-05-10' }));
