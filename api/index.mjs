import { handleCafeRequest } from '../server/cafe-api.mjs';

export default async function handler(req, res) {
  return handleCafeRequest(req, res);
}
