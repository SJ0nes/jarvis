/** A spoken reply that ends by asking the user something. */
export const endsWithQuestion = (text: string): boolean => /\?["”')\]*_\s]*$/.test(text.trim())
