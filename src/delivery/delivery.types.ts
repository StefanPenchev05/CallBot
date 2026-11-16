export interface DeliveryProvider {
  sendText(chatId: number, text: string): Promise<string>;
  sendVoice(chatId: number, audio: Buffer): Promise<string>;
}
// Future phone delivery can implement this separately without coupling telephony to Telegram.
export interface CallProvider {
  placeCall(destination: string, spokenScript: string): Promise<string>;
}
