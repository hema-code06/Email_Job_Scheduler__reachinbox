import { useSearchParams } from 'react-router-dom'
import { API_URL } from '../lib/api'

export default function LoginPage () {
  const [params] = useSearchParams()
  return (
    <div className='flex min-h-screen items-center justify-center bg-gray-50'>
      <div className='w-full max-w-md rounded-2xl border border-gray-200 bg-white p-10'>
        <h1 className='mb-8 text-center text-4xl font-bold'>Login</h1>
        <a
          href={`${API_URL}/api/auth/google`}
          className='flex items-center justify-center rounded-lg bg-green-50 py-4 text-lg font-medium hover:bg-green-100'
        >
          Login with Google
        </a>
        {params.get('error') && (
          <p className='mt-4 text-center text-sm text-red-600'>
            Google login failed. Please try again.
          </p>
        )}
      </div>
    </div>
  )
}
