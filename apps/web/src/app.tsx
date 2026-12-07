import { Link, Route, Routes } from 'react-router'
import { DocumentList } from './document-list'
import { DocumentDetailPage } from './document-detail'

/** Keep shared navigation mounted while switching between the list and document detail. */
export function App() {
  return (
    <>
      <header className="topbar">
        <div className="frame">
          <Link className="brand" to="/">Lomi Labs</Link>
          <span className="workspace">Document review</span>
        </div>
      </header>
      <main className="frame">
        <Routes>
          <Route index element={<DocumentList />} />
          <Route path="documents/:id" element={<DocumentDetailPage />} />
          <Route path="*" element={<><h1>Page not found</h1><Link to="/">Back to documents</Link></>} />
        </Routes>
      </main>
    </>
  )
}
