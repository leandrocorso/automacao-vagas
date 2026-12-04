import Database from "better-sqlite3";
import crypto from "node:crypto";
import path from "node:path";

const DB_PATH = path.resolve(process.cwd(), "vagas.db");

export const db = new Database(DB_PATH);

db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS vagas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    linkedin_id TEXT NOT NULL UNIQUE,
    url TEXT NOT NULL,
    titulo TEXT NOT NULL,
    empresa TEXT NOT NULL,
    descricao TEXT NOT NULL,
    easy_apply INTEGER NOT NULL DEFAULT 0,
    nota REAL,
    analise_texto TEXT,
    status TEXT NOT NULL DEFAULT 'COLETADA',
    email_triagem_enviado INTEGER NOT NULL DEFAULT 0,
    drive_url TEXT,
    erro_msg TEXT,
    aplicada_em TEXT,
    email_relatorio_enviado INTEGER NOT NULL DEFAULT 0,
    criado_em TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
  );
`);

const colunasExistentes = db
  .pragma("table_info(vagas)") as Array<{ name: string }>;
const nomesColunas = new Set(colunasExistentes.map((c) => c.name));

if (!nomesColunas.has("drive_url")) {
  db.exec("ALTER TABLE vagas ADD COLUMN drive_url TEXT;");
}
if (!nomesColunas.has("erro_msg")) {
  db.exec("ALTER TABLE vagas ADD COLUMN erro_msg TEXT;");
}
if (!nomesColunas.has("aplicada_em")) {
  db.exec("ALTER TABLE vagas ADD COLUMN aplicada_em TEXT;");
}
if (!nomesColunas.has("email_relatorio_enviado")) {
  db.exec(
    "ALTER TABLE vagas ADD COLUMN email_relatorio_enviado INTEGER NOT NULL DEFAULT 0;"
  );
}

export type StatusVaga =
  | "COLETADA"
  | "ANALISADA"
  | "PRONTA"
  | "ENVIADA"
  | "EXTERNA_MANUAL"
  | "ENCERRADA"
  | "ERRO";

export interface VagaRow {
  id: number;
  linkedin_id: string;
  url: string;
  titulo: string;
  empresa: string;
  descricao: string;
  easy_apply: number;
  nota: number | null;
  analise_texto: string | null;
  status: StatusVaga;
  email_triagem_enviado: number;
  drive_url: string | null;
  erro_msg: string | null;
  aplicada_em: string | null;
  email_relatorio_enviado: number;
  criado_em: string;
}

export interface NovaVagaInput {
  linkedin_id: string;
  url: string;
  titulo: string;
  empresa: string;
  descricao: string;
  easy_apply: boolean;
}

const stmtExiste = db.prepare<[string], { existe: number }>(
  "SELECT 1 AS existe FROM vagas WHERE linkedin_id = ? LIMIT 1"
);

const stmtInserir = db.prepare(`
  INSERT OR IGNORE INTO vagas (
    linkedin_id,
    url,
    titulo,
    empresa,
    descricao,
    easy_apply,
    status
  ) VALUES (
    @linkedin_id,
    @url,
    @titulo,
    @empresa,
    @descricao,
    @easy_apply,
    'COLETADA'
  )
`);

const stmtPendentesAnalise = db.prepare<[], VagaRow>(
  "SELECT * FROM vagas WHERE nota IS NULL ORDER BY id ASC"
);

const stmtSalvarAnalise = db.prepare<[number, string, number]>(`
  UPDATE vagas
  SET nota = ?,
      analise_texto = ?,
      status = 'ANALISADA'
  WHERE id = ?
`);

const stmtPendentesEmail = db.prepare<[number], VagaRow>(`
  SELECT * FROM vagas
  WHERE nota IS NOT NULL
    AND nota >= ?
    AND email_triagem_enviado = 0
  ORDER BY nota DESC, id ASC
`);

const stmtMarcarEmail = db.prepare<[number]>(
  "UPDATE vagas SET email_triagem_enviado = 1 WHERE id = ?"
);

const stmtPorId = db.prepare<[number], VagaRow>(
  "SELECT * FROM vagas WHERE id = ?"
);

const stmtPorLinkedinId = db.prepare<[string], VagaRow>(
  "SELECT * FROM vagas WHERE linkedin_id = ?"
);

const stmtAtualizarStatus = db.prepare<[StatusVaga, number]>(
  "UPDATE vagas SET status = ? WHERE id = ?"
);

const stmtSalvarDriveUrl = db.prepare<[string, number]>(
  "UPDATE vagas SET drive_url = ? WHERE id = ?"
);

const stmtRegistrarAplicacao = db.prepare<
  [StatusVaga, string | null, number]
>(`
  UPDATE vagas
  SET status = ?,
      erro_msg = ?,
      aplicada_em = datetime('now', 'localtime'),
      email_relatorio_enviado = 0
  WHERE id = ?
`);

const stmtListarAnalisadas = db.prepare<[], VagaRow>(
  "SELECT * FROM vagas WHERE nota IS NOT NULL ORDER BY nota DESC, id ASC"
);

const stmtListarAnalisadasPorNotaMinima = db.prepare<[number], VagaRow>(`
  SELECT * FROM vagas
  WHERE status = 'ANALISADA'
    AND nota IS NOT NULL
    AND nota >= ?
  ORDER BY nota DESC, id ASC
`);

const stmtListarProntasSemDrivePorNotaMinima = db.prepare<[number], VagaRow>(`
  SELECT * FROM vagas
  WHERE status = 'PRONTA'
    AND (drive_url IS NULL OR drive_url = '')
    AND nota IS NOT NULL
    AND nota >= ?
  ORDER BY nota DESC, id ASC
`);

export function vagaExistePorLinkedinId(linkedinId: string): boolean {
  return Boolean(stmtExiste.get(linkedinId));
}

export function inserirVaga(vaga: NovaVagaInput): boolean {
  const info = stmtInserir.run({
    linkedin_id: vaga.linkedin_id,
    url: vaga.url,
    titulo: vaga.titulo,
    empresa: vaga.empresa,
    descricao: vaga.descricao,
    easy_apply: vaga.easy_apply ? 1 : 0,
  });
  return info.changes > 0;
}

export function listarVagasPendentesAnalise(): VagaRow[] {
  return stmtPendentesAnalise.all();
}

export function salvarAnaliseVaga(
  id: number,
  nota: number,
  analiseTexto: string
): void {
  stmtSalvarAnalise.run(nota, analiseTexto, id);
}

export function listarVagasPendentesEmailTriagem(notaMinima = 7): VagaRow[] {
  return stmtPendentesEmail.all(notaMinima);
}

export const marcarEmailTriagemEnviado = db.transaction((ids: number[]) => {
  for (const id of ids) {
    stmtMarcarEmail.run(id);
  }
});

export function buscarVagaPorIdentificador(
  identificador: string,
  modo: "auto" | "id" | "linkedin_id" = "auto"
): VagaRow | undefined {
  const limpo = identificador.trim();
  if (!limpo) return undefined;

  if (modo === "id") {
    const idNum = Number(limpo);
    return Number.isInteger(idNum) ? stmtPorId.get(idNum) : undefined;
  }

  if (modo === "linkedin_id") {
    return stmtPorLinkedinId.get(limpo);
  }

  // Modo "auto": tenta primeiro por linkedin_id; se não achar e for inteiro, busca pelo id interno
  const porLinkedin = stmtPorLinkedinId.get(limpo);
  if (porLinkedin) return porLinkedin;

  const idNum = Number(limpo);
  if (Number.isInteger(idNum) && idNum > 0) {
    return stmtPorId.get(idNum);
  }

  return undefined;
}

export function atualizarStatusVaga(id: number, status: StatusVaga): void {
  stmtAtualizarStatus.run(status, id);
}

export function salvarDriveUrlVaga(id: number, driveUrl: string): void {
  stmtSalvarDriveUrl.run(driveUrl, id);
}

export function registrarResultadoAplicacao(
  id: number,
  status: "ENVIADA" | "EXTERNA_MANUAL" | "ENCERRADA" | "ERRO",
  erroMsg: string | null = null
): void {
  stmtRegistrarAplicacao.run(status, erroMsg, id);
}

export function listarVagasAnalisadas(): VagaRow[] {
  return stmtListarAnalisadas.all();
}

export function listarVagasAnalisadasPorNotaMinima(
  notaMinima: number
): VagaRow[] {
  return stmtListarAnalisadasPorNotaMinima.all(notaMinima);
}

export function listarVagasProntasSemDrivePorNotaMinima(
  notaMinima: number
): VagaRow[] {
  return stmtListarProntasSemDrivePorNotaMinima.all(notaMinima);
}

export interface VagaHistoricoBusca {
  id: number;
  titulo: string;
  empresa: string;
  nota: number;
  easy_apply: number;
  status: StatusVaga;
  analise_texto: string | null;
}

export interface ResumoHistoricoBusca {
  totalAnalisadas: number;
  vagasBoas: VagaHistoricoBusca[];
  vagasRuins: VagaHistoricoBusca[];
  assinaturaHistorico: string;
}

const stmtHistoricoBusca = db.prepare<[], VagaHistoricoBusca>(`
  SELECT id, titulo, empresa, nota, easy_apply, status, analise_texto
  FROM vagas
  WHERE nota IS NOT NULL
  ORDER BY nota DESC, id DESC
`);

export function obterResumoHistoricoBusca(): ResumoHistoricoBusca {
  const rows = stmtHistoricoBusca.all();

  const vagasBoas = rows.filter((r) => r.nota >= 7).slice(0, 25);
  const vagasRuins = rows
    .filter((r) => r.nota <= 5.5)
    .sort((a, b) => a.nota - b.nota || b.id - a.id)
    .slice(0, 30);

  const assinaturaHistorico = crypto
    .createHash("sha256")
    .update(rows.map((r) => `${r.id}:${r.nota}`).join("|"))
    .digest("hex");

  return {
    totalAnalisadas: rows.length,
    vagasBoas,
    vagasRuins,
    assinaturaHistorico,
  };
}
