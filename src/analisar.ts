import "dotenv/config";
import { Type, Schema } from "@google/genai";
import { listarVagasPendentesAnalise, salvarAnaliseVaga, VagaRow } from "./db.js";
import { carregarBasePerfil } from "./perfil.js";
import {
  aguardar,
  gerarJsonEstruturado,
  MODELO_FALLBACK,
  MODELO_GEMINI,
  obterClienteGemini,
} from "./gemini.js";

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

  const { dados: parsed, modeloUsado } =
    await gerarJsonEstruturado<AnaliseEstruturada>({
      prompt,
      schema: analiseSchema,
      temperature: 0.2,
    });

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

export async function analisarVagasPendentes(): Promise<void> {
  // Valida GEMINI_API_KEY logo no início
  obterClienteGemini();

  console.log(
    `Modelo Gemini selecionado: ${MODELO_GEMINI}${
      MODELO_FALLBACK ? ` (fallback: ${MODELO_FALLBACK})` : ""
    }`
  );

  const perfilCompleto = carregarBasePerfil("./perfil");
  const pendentes = listarVagasPendentesAnalise();

  if (pendentes.length === 0) {
    console.log("Nenhuma vaga pendente de análise (nota IS NULL).");
    return;
  }

  console.log(
    `Iniciando análise de ${pendentes.length} vaga(s) utilizando o modelo "${MODELO_GEMINI}"...`
  );

  let analisadasComSucesso = 0;

  for (let i = 0; i < pendentes.length; i++) {
    const vaga = pendentes[i];
    const prefixo = `[${i + 1}/${pendentes.length}]`;

    try {
      const { nota, analiseTexto, modeloUsado } = await avaliarVagaComGemini(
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

if (require.main === module) {
  analisarVagasPendentes().catch((err) => {
    console.error("Erro na execução da análise:", err);
    process.exit(1);
  });
}
