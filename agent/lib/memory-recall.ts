export function memoryRecallQuery(text: string): string {
    // Search counts expanded terms. Keep both the input length and the number of words small.
    return text.slice(0, 384).match(/[\p{L}\p{M}\p{N}]+/gu)?.slice(0, 32).join(" ") ?? "";
}
