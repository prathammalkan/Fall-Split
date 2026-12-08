import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { LoadingScreen } from './LoadingScreen';

describe('LoadingScreen', () => {
  it('renders minimal calm Fall Split loading indicator', () => {
    render(<LoadingScreen />);

    expect(screen.getByRole('status', { name: 'Loading Fall Split' })).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Fall Split logo' })).toBeTruthy();
    expect(screen.getByText('Developed by Pratham Malkan')).toBeTruthy();
  });

  it('renders compact inline loading status', () => {
    render(<LoadingScreen variant="inline" />);

    expect(screen.getByRole('status', { name: 'Loading view' })).toBeTruthy();
  });
});
