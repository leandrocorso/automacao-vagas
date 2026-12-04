import "dotenv/config";
import * as fs from "node:fs";
import * as path from "node:path";
import { Type, Schema } from "@google/genai";
import { carregarBasePerfil } from "./perfil.js";
import { gerarJsonEstruturado } from "./gemini.js";

export type TipoCampoFormulario =
  | "text"
  | "number"
  | "textarea"
  | "select"
  | "radio"
  | "checkbox";

export interface PerguntaTriagem {
  id: string;
  label: string;
  tipo: TipoCampoFormulario;
  obrigatoria: boolean;
  opcoes?: string[];
}

export interface RespostaTriagem {
  id: string;
  resposta: string;
  confianca: "alta" | "media" | "baixa";
  precisa_revisao: boolean;
  justificativa: string;
}

export interface ContextoVaga {
  titulo: string;
  empresa: string;
  descricao: string;
  curriculoGeradoMd?: string;
}

const triagemSchema: Schema = {
  type: Type.OBJECT,
  properties: {
    respostas: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING },
          resposta: { type: Type.STRING },
          confianca: {
            type: Type.STRING,
            enum: ["alta", "media", "baixa"],
          },
          precisa_revisao: { type: Type.BOOLEAN },
          justificativa: { type: Type.STRING },
        },
        required: [
          "id",
          "resposta",
          "confianca",
          "precisa_revisao",
          "justificativa",
        ],
      },
    },
  },
  required: ["respostas"],
};

function arredondarMultiplo5Acima(valor: number): number {
  return Math.ceil(valor / 5) * 5;
}

function extrairPretensaoPjMensal(basePerfil: string): number {
  const match = basePerfil.match(/PJ\s*R\\?\$?\s*([\d.]+)(?:,(\d{2}))?/i);
  if (match?.[1]) {
    const inteiro = match[1].replace(/\./g, "");
    const centavos = match[2] ? `.${match[2]}` : "";
    const parsed = Number(`${inteiro}${centavos}`);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return 13000;
}

export async function responderPerguntasTriagem(
  vaga: ContextoVaga,
  perguntas: PerguntaTriagem[]
): Promise<RespostaTriagem[]> {
  if (perguntas.length === 0) return [];

  const systemPrompt = fs.readFileSync(
    path.resolve(process.cwd(), "prompts/career-assistant.md"),
    "utf-8"
  );
  const basePerfil = carregarBasePerfil("./perfil");
  const cotacaoUsd = Number(process.env.COTACAO_USD_BRL) || 5.8;

  const pjMensalBrl = extrairPretensaoPjMensal(basePerfil);
  const horaBrutaBrl = pjMensalBrl / 160;
  const valorHoraPjBrl = arredondarMultiplo5Acima(horaBrutaBrl);
  const valorHoraPjUsd = arredondarMultiplo5Acima(horaBrutaBrl / cotacaoUsd);

  const blocoCurriculoGerado = vaga.curriculoGeradoMd
    ? `CURRÍCULO GERADO PARA ESTA VAGA (FONTE PRIORITÁRIA PARA EXPERIÊNCIAS, CARGOS, DATAS, CIDADES E DESCRIÇÕES):\n${vaga.curriculoGeradoMd}\n\n`
    : "";

  const prompt = `
${blocoCurriculoGerado}BASE DE CONHECIMENTO COMPLEMENTAR DO CANDIDATO:
${basePerfil}

VAGA:
${vaga.titulo} — ${vaga.empresa}
${vaga.descricao}

PERGUNTAS DO FORMULÁRIO DE TRIAGEM (JSON):
${JSON.stringify(perguntas, null, 2)}

REGRAS DE PREENCHIMENTO:
1. Para campos do tipo "number" — e também para campos "text" que perguntem anos de experiência, pretensão salarial ou valor/hora (pois o LinkedIn valida como número puro) — retorne APENAS dígitos inteiros (ex: "10", "13000", "${valorHoraPjBrl}"). Nunca inclua "R$", "USD", pontos de milhar, vírgulas ou texto.
2. Para campos do tipo "select" ou "radio", retorne EXATAMENTE uma das strings listadas em "opcoes".
3. Para campos de datas de experiência profissional ("From (Início) - Mês", "From (Início) - Ano", "To (Fim) - Mês", "To (Fim) - Ano"), consulte o CURRÍCULO GERADO (e a base de perfil caso necessário) para a empresa/cargo indicados no label e retorne EXATAMENTE a opção correspondente dentro de "opcoes" (ex: "Setembro" ou "9" ou "09", conforme estiver escrito em "opcoes").
4. Para campos "textarea" sobre experiências ou "Description" de um cargo, use os bullets/descrição do CURRÍCULO GERADO para aquela empresa (ou método STAR para perguntas abertas).
5. Para pretensão salarial MENSAL, use os valores de Sobre.md. Quando for perguntado o VALOR/HORA (hourly rate / taxa horária / valor por hora), use SEMPRE a pretensão PJ mensal (R$ ${pjMensalBrl} / 160h = ${horaBrutaBrl.toFixed(2)}) arredondada PARA CIMA em múltiplos de 5:
   - Em BRL (padrão): retorne EXATAMENTE "${valorHoraPjBrl}".
   - Em USD/dólar (somente se a pergunta exigir explicitamente USD / dólar): retorne EXATAMENTE "${valorHoraPjUsd}" (conversão por ${cotacaoUsd} BRL/USD arredondada para cima em múltiplo de 5).
6. Para campos de cidade/localização ("City", "Location", "Cidade", "Localidade"), use a cidade indicada no CURRÍCULO GERADO para aquela experiência (ou Curitiba, Paraná, Brasil para endereço atual), SEMPRE em alfabeto latino e NUNCA em caracteres cirílicos.
7. Se a informação genuinamente não existir nem no currículo gerado nem nos arquivos de perfil, ou envolver dado sensível (CPF, RG, dependentes), deixe "resposta" vazia, marque "confianca": "baixa" e "precisa_revisao": true.
`;

  const { dados } = await gerarJsonEstruturado<{ respostas: RespostaTriagem[] }>(
    {
      prompt,
      schema: triagemSchema,
      systemInstruction: systemPrompt,
      temperature: 0.1,
    }
  );

  return dados.respostas;
}
