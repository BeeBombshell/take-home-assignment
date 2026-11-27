import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { BrowserRouter } from 'react-router'
import '@fontsource-variable/dm-sans'
import { App } from './app'
import './styles.css'

const root = document.getElementById('root')
if (root === null) {
  throw new Error('Missing root element')
}

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })

createRoot(root).render(
  <QueryClientProvider client={client}>
    <BrowserRouter><App /></BrowserRouter>
  </QueryClientProvider>,
)
