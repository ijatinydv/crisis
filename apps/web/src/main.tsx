import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import './styles.css'

// this mounts the operations console into the page root
ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
