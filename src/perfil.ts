import * as fs from "node:fs";
import * as path from "node:path";

function listarArquivosMd(dirBase: string, dirAtual = dirBase): string[] {
  const entradas = fs.readdirSync(dirAtual, { withFileTypes: true });
  const arquivos: string[] = [];

  for (const entrada of entradas) {
    const caminhoCompleto = path.join(dirAtual, entrada.name);
    if (entrada.isDirectory()) {
      arquivos.push(...listarArquivosMd(dirBase, caminhoCompleto));
    } else if (entrada.isFile() && entrada.name.endsWith(".md")) {
      arquivos.push(caminhoCompleto);
    }
  }

  return arquivos;
}

export interface OpcoesBasePerfil {
  excluirArquivos?: string[];
}

export function carregarBasePerfil(
  pastaPerfil = "./perfil",
  opcoes?: OpcoesBasePerfil
): string {
  const dirAbsoluto = path.resolve(pastaPerfil);
  const arquivos = listarArquivosMd(dirAbsoluto);

  const exclusoes = new Set(
    (opcoes?.excluirArquivos ?? []).map((item) =>
      item.replace(/\\/g, "/").trim().toLowerCase()
    )
  );

  const filtrados =
    exclusoes.size === 0
      ? arquivos
      : arquivos.filter((caminho) => {
          const relativo = path
            .relative(dirAbsoluto, caminho)
            .replace(/\\/g, "/")
            .toLowerCase();
          const nomeBase = path.basename(caminho).toLowerCase();
          return !exclusoes.has(relativo) && !exclusoes.has(nomeBase);
        });

  if (filtrados.length === 0) {
    throw new Error(`Nenhum arquivo .md encontrado em ${dirAbsoluto}`);
  }

  return filtrados
    .map((caminho) => {
      const relativo = path.relative(dirAbsoluto, caminho).replace(/\\/g, "/");
      const conteudo = fs.readFileSync(caminho, "utf-8");
      return `=== ARQUIVO: ${relativo} ===\n${conteudo}`;
    })
    .join("\n\n");
}
