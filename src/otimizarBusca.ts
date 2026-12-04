import "dotenv/config";
import crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Schema, Type } from "@google/genai";
import {
  obterResumoHistoricoBusca,
  VagaHistoricoBusca,
} from "./db.js";
import {
  baixarArquivosPerfilDrive,
  DRIVE_PERFIL_PATH,
  listarArquivosPerfilDrive,
} from "./drive.js";
import {
  gerarJsonEstruturado,
  MODELO_FALLBACK,
  MODELO_GEMINI,
  obterClienteGemini,
} from "./gemini.js";

export const BUSCA_CONFIG_PATH = path.resolve(
  process.cwd(),
  "busca-perfil.json"
);

const MAX_CHARS_PERFIL_CONSOLIDADO = 240_000;

export interface QueryBuscaLinkedin {
  nome: string;
  keywords: string;
  foco: string;
}

export interface ConfiguracaoBuscaPerfil {
  geradoEm: string;
  modeloUsado: string;
  pastaDrive: string;
  arquivosDrive: string[];
  assinaturaDrive: string;
  assinaturaHistorico: string;
  totalVagasHistorico: number;
  queries: QueryBuscaLinkedin[];
  termos_bloqueados_titulo: string[];
  termos_positivos_titulo: string[];
  observacoes: string;
}

interface OtimizacaoBuscaRespostaGemini {
  queries: QueryBuscaLinkedin[];
  termos_bloqueados_titulo: string[];
  termos_positivos_titulo: string[];
  observacoes: string;
}

const otimizacaoBuscaSchema: Schema = {
  type: Type.OBJECT,
  properties: {
    queries: {
      type: Type.ARRAY,
      description:
        "Lista com 4 queries booleanas complementares e concisas para o parâmetro keywords da busca do LinkedIn.",
      items: {
        type: Type.OBJECT,
        properties: {
          nome: {
            type: Type.STRING,
            description:
              "Nome curto da frente de busca (ex.: 'Frontend React/TypeScript Sênior').",
          },
          keywords: {
            type: Type.STRING,
            description:
              "Query booleana válida no LinkedIn usando AND, OR, NOT em maiúsculas, parênteses e aspas (40 a 150 caracteres).",
          },
          foco: {
            type: Type.STRING,
            description:
              "Explicação breve do recorte de perfil que esta query prioriza.",
          },
        },
        required: ["nome", "keywords", "foco"],
      },
    },
    termos_bloqueados_titulo: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        "10 a 25 termos/expressões específicos que, quando aparecem no título da vaga, indicam desalinhamento claro (stack errada, área diferente ou senioridade incompatível).",
    },
    termos_positivos_titulo: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        "8 a 15 termos/expressões que indicam forte alinhamento no título da vaga para priorização dos cards.",
    },
    observacoes: {
      type: Type.STRING,
      description:
        "Resumo objetivo das decisões tomadas a partir do perfil no Drive e do histórico de avaliações.",
    },
  },
  required: [
    "queries",
    "termos_bloqueados_titulo",
    "termos_positivos_titulo",
    "observacoes",
  ],
};

function normalizarTextoBusca(texto: string): string {
  return texto
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function escaparRegex(texto: string): string {
  return texto.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function contemTermoComFronteira(
  tituloNormalizado: string,
  termoNormalizado: string
): boolean {
  if (!termoNormalizado) return false;
  const inicio = /^[a-z0-9]/.test(termoNormalizado) ? "(?<![a-z0-9])" : "";
  const fim = /[a-z0-9]$/.test(termoNormalizado) ? "(?![a-z0-9])" : "";
  const regex = new RegExp(
    `${inicio}${escaparRegex(termoNormalizado)}${fim}`,
    "i"
  );
  return regex.test(tituloNormalizado);
}

export function encontrarTermoBloqueado(
  titulo: string,
  termosBloqueados: string[]
): string | null {
  const tituloNormalizado = normalizarTextoBusca(titulo);
  if (!tituloNormalizado) return null;

  for (const termo of termosBloqueados) {
    const termoNormalizado = normalizarTextoBusca(termo);
    if (contemTermoComFronteira(tituloNormalizado, termoNormalizado)) {
      return termo;
    }
  }

  return null;
}

export function pontuarTituloPositivo(
  titulo: string,
  termosPositivos: string[]
): number {
  const tituloNormalizado = normalizarTextoBusca(titulo);
  if (!tituloNormalizado) return 0;

  const vistos = new Set<string>();
  let pontos = 0;

  for (const termo of termosPositivos) {
    const termoNormalizado = normalizarTextoBusca(termo);
    if (!termoNormalizado || vistos.has(termoNormalizado)) continue;
    vistos.add(termoNormalizado);

    if (contemTermoComFronteira(tituloNormalizado, termoNormalizado)) {
      pontos++;
    }
  }

  return pontos;
}

export function carregarConfiguracaoBuscaLocal(): ConfiguracaoBuscaPerfil | null {
  if (!fs.existsSync(BUSCA_CONFIG_PATH)) return null;

  try {
    const raw = fs.readFileSync(BUSCA_CONFIG_PATH, "utf-8");
    const parsed = JSON.parse(raw) as Partial<ConfiguracaoBuscaPerfil>;
    if (!Array.isArray(parsed.queries) || parsed.queries.length === 0) {
      return null;
    }

    return {
      geradoEm: parsed.geradoEm ?? "",
      modeloUsado: parsed.modeloUsado ?? "",
      pastaDrive: parsed.pastaDrive ?? "",
      arquivosDrive: Array.isArray(parsed.arquivosDrive)
        ? parsed.arquivosDrive
        : [],
      assinaturaDrive: parsed.assinaturaDrive ?? "",
      assinaturaHistorico: parsed.assinaturaHistorico ?? "",
      totalVagasHistorico: Number(parsed.totalVagasHistorico ?? 0),
      queries: parsed.queries.filter(
        (q): q is QueryBuscaLinkedin =>
          Boolean(q && typeof q.keywords === "string" && q.keywords.trim())
      ),
      termos_bloqueados_titulo: Array.isArray(parsed.termos_bloqueados_titulo)
        ? parsed.termos_bloqueados_titulo
        : [],
      termos_positivos_titulo: Array.isArray(parsed.termos_positivos_titulo)
        ? parsed.termos_positivos_titulo
        : [],
      observacoes: parsed.observacoes ?? "",
    };
  } catch {
    return null;
  }
}

function extrairResumoAnalise(analiseTexto: string | null): string {
  if (!analiseTexto) return "";

  const texto = analiseTexto.replace(/\r/g, "").trim();
  if (!texto) return "";

  const matchVeredito = texto.match(/Veredito:\s*([\s\S]*)$/i);
  const matchFracos = texto.match(
    /Pontos Fracos:\s*([\s\S]*?)(?:\n\s*Veredito:|$)/i
  );

  const partes: string[] = [];
  if (matchFracos?.[1]) {
    const bullets = matchFracos[1]
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 2)
      .join(" ");
    if (bullets) partes.push(`Fracos: ${bullets}`);
  }
  if (matchVeredito?.[1]) {
    const veredito = matchVeredito[1].replace(/\s+/g, " ").trim();
    if (veredito) partes.push(`Veredito: ${veredito}`);
  }

  const resumo = (partes.length > 0 ? partes.join(" | ") : texto.replace(/\s+/g, " "))
    .trim();
  return resumo.length > 240 ? `${resumo.slice(0, 237)}...` : resumo;
}

function formatarListaHistorico(
  vagas: VagaHistoricoBusca[],
  vazioMsg: string
): string {
  if (vagas.length === 0) return vazioMsg;
  return vagas
    .map((v) => {
      const resumo = extrairResumoAnalise(v.analise_texto);
      return `- Nota ${v.nota.toFixed(1)} | "${v.titulo}" @ ${v.empresa}${
        resumo ? ` — ${resumo}` : ""
      }`;
    })
    .join("\n");
}

function deduplicarTermos(termos: string[]): string[] {
  const vistos = new Set<string>();
  const limpos: string[] = [];

  for (const termo of termos) {
    const t = termo.trim();
    const norm = normalizarTextoBusca(t);
    if (!norm || vistos.has(norm)) continue;
    vistos.add(norm);
    limpos.push(t);
  }

  return limpos;
}

function montarTextoConsolidadoPerfil(
  arquivosComConteudo: Array<{ caminhoRelativo: string; conteudo: string }>
): string {
  const blocos: string[] = [];
  let acumulado = 0;

  for (const arq of arquivosComConteudo) {
    const bloco = `=== ARQUIVO DRIVE: ${arq.caminhoRelativo} ===\n${arq.conteudo.trim()}`;
    if (acumulado + bloco.length > MAX_CHARS_PERFIL_CONSOLIDADO) {
      const restante = MAX_CHARS_PERFIL_CONSOLIDADO - acumulado;
      if (restante > 200) {
        blocos.push(
          `${bloco.slice(0, restante)}\n...[conteúdo truncado pelo limite de contexto]`
        );
      }
      break;
    }
    blocos.push(bloco);
    acumulado += bloco.length + 2;
  }

  return blocos.join("\n\n");
}

export async function otimizarBuscaPerfil(opcoes?: {
  forcar?: boolean;
}): Promise<ConfiguracaoBuscaPerfil> {
  const forcar = Boolean(opcoes?.forcar);

  console.log(
    `Verificando material do perfil no Google Drive ("${DRIVE_PERFIL_PATH}")...`
  );
  const { arquivos } = await listarArquivosPerfilDrive(DRIVE_PERFIL_PATH);

  if (arquivos.length === 0) {
    throw new Error(
      `Nenhum arquivo .md ou .txt encontrado na pasta "${DRIVE_PERFIL_PATH}" do Google Drive.`
    );
  }

  const assinaturaDrive = crypto
    .createHash("sha256")
    .update(
      arquivos
        .map(
          (a) =>
            `${a.id}:${a.caminhoRelativo}:${a.modifiedTime}:${a.size ?? ""}`
        )
        .join("\n")
    )
    .digest("hex");

  const historico = obterResumoHistoricoBusca();
  const cache = carregarConfiguracaoBuscaLocal();

  if (
    !forcar &&
    cache &&
    cache.pastaDrive === DRIVE_PERFIL_PATH &&
    cache.assinaturaDrive === assinaturaDrive &&
    cache.assinaturaHistorico === historico.assinaturaHistorico
  ) {
    console.log(
      `Cache de busca já está atualizado (${arquivos.length} arquivo(s) no Drive, ${historico.totalAnalisadas} vaga(s) no histórico). Use --forcar para regenerar.`
    );
    return cache;
  }

  obterClienteGemini();

  console.log(
    `Baixando ${arquivos.length} arquivo(s) (.md/.txt) de "${DRIVE_PERFIL_PATH}"...`
  );
  const arquivosBaixados = await baixarArquivosPerfilDrive(arquivos);
  const perfilConsolidado = montarTextoConsolidadoPerfil(arquivosBaixados);

  const blocoBoas = formatarListaHistorico(
    historico.vagasBoas,
    "- Nenhuma vaga com nota >= 7.0 registrada ainda."
  );
  const blocoRuins = formatarListaHistorico(
    historico.vagasRuins,
    "- Nenhuma vaga com nota <= 5.5 registrada ainda."
  );

  console.log(
    `Gerando estratégia de busca com Gemini (${MODELO_GEMINI}${
      MODELO_FALLBACK ? `, fallback: ${MODELO_FALLBACK}` : ""
    }) considerando ${historico.totalAnalisadas} vaga(s) do histórico...`
  );

  const prompt = `Você é um especialista em recrutamento técnico e Boolean Search no LinkedIn.
Com base EXCLUSIVAMENTE no perfil real do candidato (extraído do Google Drive) e no histórico de aderência das vagas já avaliadas, gere uma configuração de busca automatizada altamente precisa para o LinkedIn.

=== PERFIL DO CANDIDATO (GOOGLE DRIVE: "${DRIVE_PERFIL_PATH}") ===
${perfilConsolidado}

=== HISTÓRICO DE VAGAS BEM AVALIADAS (nota >= 7.0) ===
${blocoBoas}

=== HISTÓRICO DE VAGAS MAL AVALIADAS / RUÍDO (nota <= 5.5) ===
${blocoRuins}

=== INSTRUÇÕES RIGOROSAS ===
1. Gere EXATAMENTE 4 queries complementares (entre 3 e 5 no máximo) para o campo "keywords" da busca de vagas do LinkedIn:
   - Use sintaxe booleana válida do LinkedIn: operadores AND, OR, NOT sempre em MAIÚSCULAS, parênteses e aspas duplas "..." para termos compostos.
   - Mantenha cada query concisa (cerca de 40 a 150 caracteres) e sem aninhamento excessivo, pois queries longas demais retornam 0 vagas no LinkedIn.
   - Cubra as frentes mais fortes e reais do candidato (ex.: Frontend React/Next.js/TypeScript Sênior, Fullstack React/Node.js/TypeScript, Fullstack React/Laravel, Design System / Liderança Técnica Frontend), contemplando variações comuns de títulos em português e inglês.
   - Use o histórico de vagas ruins para excluir com NOT os desvios recorrentes (ex.: .NET, Java, Adobe, Martech, SAP, Angular, etc., conforme os dados reais) sem bloquear vagas aderentes.
2. Gere "termos_bloqueados_titulo" (10 a 25 termos ou expressões curtas):
   - Palavras ou expressões que, se aparecerem no TÍTULO da vaga, indicam incompatibilidade imediata (stack principal estranha ao candidato, área fora do escopo ou senioridade incompatível como estágio/júnior/trainee).
   - NUNCA inclua termos genéricos ou termos centrais do perfil do candidato (nunca bloqueie React, Next.js, TypeScript, JavaScript, Node.js, Laravel, PHP, Frontend, Front-end, Fullstack, Full Stack, Software Engineer, Sênior, Senior, Tech Lead).
   - Evite palavras muito curtas ambíguas sem contexto se puderem gerar falso positivo.
3. Gere "termos_positivos_titulo" (8 a 15 termos ou expressões):
   - Sinais fortes no título da vaga para priorizar a ordem de coleta dos cards.
4. Preencha "observacoes" com um resumo objetivo do que foi ajustado com base no perfil e no histórico.`;

  const { dados, modeloUsado } =
    await gerarJsonEstruturado<OtimizacaoBuscaRespostaGemini>({
      prompt,
      schema: otimizacaoBuscaSchema,
      temperature: 0.2,
    });

  const queries = (dados.queries ?? [])
    .map((q) => ({
      nome: q.nome?.trim() || "Busca otimizada",
      keywords: q.keywords?.trim() || "",
      foco: q.foco?.trim() || "",
    }))
    .filter((q) => Boolean(q.keywords));

  if (queries.length === 0) {
    throw new Error(
      "O Gemini não retornou nenhuma query válida para a busca no LinkedIn."
    );
  }

  const termosBloqueados = deduplicarTermos(
    dados.termos_bloqueados_titulo ?? []
  );
  const termosPositivos = deduplicarTermos(
    dados.termos_positivos_titulo ?? []
  );

  const configuracao: ConfiguracaoBuscaPerfil = {
    geradoEm: new Date().toISOString(),
    modeloUsado,
    pastaDrive: DRIVE_PERFIL_PATH,
    arquivosDrive: arquivos.map((a) => a.caminhoRelativo),
    assinaturaDrive,
    assinaturaHistorico: historico.assinaturaHistorico,
    totalVagasHistorico: historico.totalAnalisadas,
    queries,
    termos_bloqueados_titulo: termosBloqueados,
    termos_positivos_titulo: termosPositivos,
    observacoes: (dados.observacoes ?? "").trim(),
  };

  fs.writeFileSync(
    BUSCA_CONFIG_PATH,
    JSON.stringify(configuracao, null, 2),
    "utf-8"
  );

  console.log(`\nConfiguração salva em: ${BUSCA_CONFIG_PATH}`);
  console.log(`Queries geradas (${queries.length}):`);
  for (const [idx, q] of queries.entries()) {
    console.log(`  ${idx + 1}. [${q.nome}] ${q.keywords}`);
  }
  console.log(
    `Termos bloqueados no título (${termosBloqueados.length}): ${termosBloqueados.join(", ")}`
  );
  if (configuracao.observacoes) {
    console.log(`Observações: ${configuracao.observacoes}`);
  }

  return configuracao;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const forcar = args.includes("--forcar") || args.includes("--force");

  otimizarBuscaPerfil({ forcar }).catch((err: unknown) => {
    console.error(
      "Erro ao otimizar busca:",
      err instanceof Error ? err.message : err
    );
    process.exit(1);
  });
}
