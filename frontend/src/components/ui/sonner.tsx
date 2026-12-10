import { Toaster as Sonner, type ToasterProps } from "sonner"
import { CircleCheckIcon, InfoIcon, TriangleAlertIcon, OctagonXIcon, Loader2Icon } from "lucide-react"

const Toaster = ({ ...props }: ToasterProps) => {
  return (
    <Sonner
      className="toaster group"
      icons={{
        success: (
          <CircleCheckIcon className="size-4" />
        ),
        info: (
          <InfoIcon className="size-4" />
        ),
        warning: (
          <TriangleAlertIcon className="size-4" />
        ),
        error: (
          <OctagonXIcon className="size-4" />
        ),
        loading: (
          <Loader2Icon className="size-4 animate-spin" />
        ),
      }}
      style={
        {
          // Follow the app theme instead of Sonner's light default. Without
          // this the toast stayed white in dark mode.
          "--normal-bg": "var(--color-bg-secondary)",
          "--normal-text": "var(--color-text)",
          "--normal-border": "var(--color-border)",
          "--success-bg": "var(--color-bg-secondary)",
          "--success-text": "var(--color-text)",
          "--success-border": "var(--color-border)",
          "--error-bg": "var(--color-bg-secondary)",
          "--error-text": "var(--color-text)",
          "--error-border": "var(--color-border)",
          "--warning-bg": "var(--color-bg-secondary)",
          "--warning-text": "var(--color-text)",
          "--warning-border": "var(--color-border)",
          "--info-bg": "var(--color-bg-secondary)",
          "--info-text": "var(--color-text)",
          "--info-border": "var(--color-border)",
          "--border-radius": "var(--radius)",
        } as React.CSSProperties
      }
      toastOptions={{
        classNames: {
          toast: "cn-toast",
        },
        style: {
          background: "var(--color-bg-secondary)",
          color: "var(--color-text)",
          border: "1px solid var(--color-border)",
          boxShadow: "0 10px 28px rgba(0, 0, 0, 0.35)",
        },
      }}
      {...props}
    />
  )
}

export { Toaster }
