import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { FeaturesProvider } from './features/useFeatures'
import { registerPegPayServiceWorker } from './utils/offlineReceipt'

registerPegPayServiceWorker()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <FeaturesProvider>
      <App />
    </FeaturesProvider>
  </StrictMode>,
)
