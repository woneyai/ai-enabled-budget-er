import * as SecureStore from "expo-secure-store";
import { WoneyClient } from "@woney/api-client";
import { SecureTokenStorage } from "./session";

const baseUrl = process.env.EXPO_PUBLIC_API_URL ?? "http://localhost:8000";
export const tokens = new SecureTokenStorage(SecureStore, baseUrl);
export const api = new WoneyClient(baseUrl, tokens);
