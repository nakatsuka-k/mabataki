/// <reference types="vite/client" />
import type { MbApi } from '../../preload/index'
declare global {
  interface Window {
    mb: MbApi
  }
}
export {}
