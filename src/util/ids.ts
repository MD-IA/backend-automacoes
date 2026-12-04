import { createHash } from 'node:crypto';

/** Id curto e estável derivado de uma chave (CPF, nome+telefone…). Serve para logar sem expor o dado pessoal. */
export const stableId = (key: string): string => createHash('sha1').update(key).digest('hex').slice(0, 12);
