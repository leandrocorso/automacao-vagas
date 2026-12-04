import "dotenv/config";
import {
  GoogleGenAI,
  Type,
  Schema,
  GenerateContentResponse,
} from "@google/genai";
import { listarVagasPendentesAnalise, salvarAnaliseVaga, VagaRow } from "./db.js";
import { carregarBasePerfil } from "./perfil.js";

const MODELO_GEMINI = process.env.GEMINI_MODEL?.trim() || "gemini-3.8-flash";
const MODELO_FALLBACK = process.env.GEMINI_FALLBACK_MODEL?.trim() || "";
const MAX_TENTATIVAS = 4;
const ESPERA_BASE_MS = 2000;
const JITTER_MAX_MS = 500;
const PAUSA_ENTRE_VAGAS_MS = 1200;

interface AnaliseEstruturada {
  nota: number;
  pontos_fortes: string[];
  pontos_fracos: string[];
  veredito: string;
}

const analiseSchema: Schema = {
  type: Type.OBJECT,
  properties: {
    nota: {
      type: Type.NUMBER,
      description:
        "Nota de 0 a 10 indicando a aderência do candidato aos requisitos da vaga.",
    },
    pontos_fortes: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        "Lista objetiva de pontos fortes e experiências do perfil alinhados à vaga.",
    },
    pontos_fracos: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        "Lista objetiva de lacunas, requisitos ausentes ou riscos em relação à vaga.",
    },
    veredito: {
      type: Type.STRING,
      description:
        "Recomendação direta sobre valer a pena se candidatar e estratégia sugerida.",
    },
  },
  required: ["nota", "pontos_fortes", "pontos_fracos", "veredito"],
};

function aguardar(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ehErroTransitorioGemini(err: unknown): boolean {
  if (!err) return false;

  const obj = err as Record<string, unknown>;
  const erroInterno =
    typeof obj.error === "object" && obj.error !== null
      ? (obj.error as Record<string, unknown>)
      : undefined;

  const statusNumerico = Number(
    obj.status ?? obj.code ?? erroInterno?.code ?? NaN
  );
  if (statusNumerico === 503 || statusNumerico === 429) {
    return true;
  }

  const statusTexto = String(erroInterno?.status ?? "");
  if (/^(UNAVAILABLE|RESOURCE_EXHAUSTED)$/i.test(statusTexto)) {
    return true;
  }

  const mensagem = err instanceof Error ? err.message : String(err);
  return /\b(503|429)\b|UNAVAILABLE|RESOURCE_EXHAUSTED/i.test(mensagem);
}

async function gerarConteudoComRetry(
  ai: GoogleGenAI,
  modelo: string,
  prompt: string,
  maxTentativas = MAX_TENTATIVAS
): Promise<GenerateContentResponse> {
  let ultimoErro: unknown;

  for (let tentativa = 1; tentativa <= maxTentativas; tentativa++) {
    try {
      return await ai.models.generateContent({
        model: modelo,
        contents: prompt,
        config: {
          responseMimeType: "application/json",
          responseSchema: analiseSchema,
          temperature: 0.2,
        },
      });
    } catch (err) {
      ultimoErro = err;

      if (tentativa < maxTentativas && ehErroTransitorioGemini(err)) {
        const jitter = Math.floor(Math.random() * (JITTER_MAX_MS + 1));
        const esperaMs = ESPERA_BASE_MS * Math.pow(2, tentativa - 1) + jitter;
        console.warn(
          `  ! [${modelo}] Erro transitório (503/429/UNAVAILABLE) na tentativa ${tentativa}/${maxTentativas}. Aguardando ${esperaMs}ms...`
        );
        await aguardar(esperaMs);
        continue;
      }

      throw err;
    }
  }

  throw ultimoErro;
}

function carregarPerfilMarkdown(): string {
  return carregarBasePerfil("./perfil");
}

function formatarAnaliseTexto(analise: AnaliseEstruturada): string {
  const fortes =
    analise.pontos_fortes.length > 0
      ? analise.pontos_fortes.map((p) => `- ${p}`).join("\n")
      : "- Nenhum ponto forte destacado.";

  const fracos =
    analise.pontos_fracos.length > 0
      ? analise.pontos_fracos.map((p) => `- ${p}`).join("\n")
      : "- Nenhuma lacuna relevante identificada.";

  return [
    "Pontos Fortes:",
    fortes,
    "",
    "Pontos Fracos:",
    fracos,
    "",
    "Veredito:",
    analise.veredito.trim(),
  ].join("\n");
}

async function avaliarVagaComGemini(
  ai: GoogleGenAI,
  perfilCompleto: string,
  vaga: VagaRow
): Promise<{ nota: number; analiseTexto: string; modeloUsado: string }> {
  const prompt = `Você é um especialista sênior em recrutamento técnico e triagem de carreira.
Compare o PERFIL DO CANDIDATO com a VAGA abaixo de forma realista, criteriosa e honesta.

=== PERFIL DO CANDIDATO ===
${perfilCompleto}

=== DADOS DA VAGA ===
Título: ${vaga.titulo}
Empresa: ${vaga.empresa}
Modalidade de candidatura: ${vaga.easy_apply ? "Easy Apply (Simplificada)" : "Site Externo"}
URL: ${vaga.url}

Descrição da Vaga:
${vaga.descricao}
`;

  let response: GenerateContentResponse;
  let modeloUsado = MODELO_GEMINI;

  try {
    response = await gerarConteudoComRetry(
      ai,
      MODELO_GEMINI,
      prompt,
      MAX_TENTATIVAS
    );
  } catch (errPrincipal) {
    if (MODELO_FALLBACK && MODELO_FALLBACK !== MODELO_GEMINI) {
      console.warn(
        `  ! Falha no modelo principal "${MODELO_GEMINI}". Tentando 1 vez com fallback "${MODELO_FALLBACK}"...`
      );
      modeloUsado = MODELO_FALLBACK;
      response = await gerarConteudoComRetry(ai, MODELO_FALLBACK, prompt, 1);
    } else {
      throw errPrincipal;
    }
  }

  const textoJson = response.text;
  if (!textoJson) {
    throw new Error("Resposta vazia da API do Gemini.");
  }

  const parsed = JSON.parse(textoJson) as AnaliseEstruturada;
  const notaBruta = Number(parsed.nota);
  if (!Number.isFinite(notaBruta)) {
    throw new Error(
      `Nota inválida retornada pelo modelo: ${String(parsed.nota)}`
    );
  }

  const notaNormalizada = Math.max(
    0,
    Math.min(10, Math.round(notaBruta * 10) / 10)
  );

  return {
    nota: notaNormalizada,
    analiseTexto: formatarAnaliseTexto(parsed),
    modeloUsado,
  };
}

async function analisarVagasPendentes(): Promise<void> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("Variável GEMINI_API_KEY não definida no arquivo .env.");
  }

  console.log(
    `Modelo Gemini selecionado: ${MODELO_GEMINI}${
      MODELO_FALLBACK ? ` (fallback: ${MODELO_FALLBACK})` : ""
    }`
  );

  const perfilCompleto = carregarPerfilMarkdown();
  const pendentes = listarVagasPendentesAnalise();

  if (pendentes.length === 0) {
    console.log("Nenhuma vaga pendente de análise (nota IS NULL).");
    return;
  }

  console.log(
    `Iniciando análise de ${pendentes.length} vaga(s) utilizando o modelo "${MODELO_GEMINI}"...`
  );

  const ai = new GoogleGenAI({ apiKey });
  let analisadasComSucesso = 0;

  for (let i = 0; i < pendentes.length; i++) {
    const vaga = pendentes[i];
    const prefixo = `[${i + 1}/${pendentes.length}]`;

    try {
      const { nota, analiseTexto, modeloUsado } = await avaliarVagaComGemini(
        ai,
        perfilCompleto,
        vaga
      );
      salvarAnaliseVaga(vaga.id, nota, analiseTexto);
      analisadasComSucesso++;
      const tagModelo =
        modeloUsado !== MODELO_GEMINI ? ` [via ${modeloUsado}]` : "";
      console.log(
        `${prefixo} Nota ${nota.toFixed(1)}${tagModelo} | #${vaga.id} "${vaga.titulo}" @ ${vaga.empresa}`
      );
    } catch (err) {
      console.error(
        `${prefixo} Erro ao analisar vaga #${vaga.id} (${vaga.titulo}):`,
        err instanceof Error ? err.message : err
      );
    }

    if (i < pendentes.length - 1) {
      await aguardar(PAUSA_ENTRE_VAGAS_MS);
    }
  }

  console.log(
    `\nAnálise finalizada! ${analisadasComSucesso}/${pendentes.length} vaga(s) atualizadas com status = 'ANALISADA'.`
  );
}

analisarVagasPendentes().catch((err) => {
  console.error("Erro na execução da análise:", err);
  process.exit(1);
});
