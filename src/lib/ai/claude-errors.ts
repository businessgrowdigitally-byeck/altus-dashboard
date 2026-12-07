/**
 * Erro da API do Claude → status HTTP e mensagem amigável em português, sem
 * detalhes internos. Usado por /api/chat e /api/command.
 */
import Anthropic from "@anthropic-ai/sdk";

export function claudeErrorInfo(err: unknown): { status: number; message: string } {
  if (err instanceof Anthropic.APIConnectionError) {
    // Falha de rede (ou tempo esgotado): sem isso o erro vira a página HTML
    // genérica e a tela só consegue mostrar "Erro desconhecido".
    return { status: 502, message: "Não foi possível conectar ao serviço de IA. Tente novamente." };
  }
  if (err instanceof Anthropic.RateLimitError) {
    return {
      status: 429,
      message: "Limite de requisições excedido. Tente novamente em instantes.",
    };
  }
  return { status: 500, message: "O serviço de IA está indisponível no momento. Tente novamente." };
}
