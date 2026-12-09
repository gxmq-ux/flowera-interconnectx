import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { SplashPage } from './pages/SplashPage';
import { AuthPage, PasswordResetPage } from './pages/AuthPage';
import { PairApprovePage, PairPage } from './pages/PairPage';
import { PlatformPage } from './pages/PlatformPage';

export function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<SplashPage />} />
        <Route path="/auth" element={<AuthPage />} />
        <Route path="/auth/reset" element={<PasswordResetPage />} />
        <Route path="/pair" element={<PairPage />} />
        <Route path="/pair/approve" element={<PairApprovePage />} />
        <Route path="/platform" element={<PlatformPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  );
}
