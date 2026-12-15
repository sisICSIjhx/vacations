"use client";

import { Circle, CircleCheck } from "lucide-react";

// Motivo obligatorio y requisitos de envío, compartidos por los formularios que
// exigen un motivo. El botón de enviar no se deshabilita por datos faltantes:
// quedaba gris sin explicación y parecía que el formulario no respondía. En su
// lugar, quien usa estos componentes valida al enviar, marca `invalido` y lleva
// el foco al campo con `campoRef`.

export function CampoMotivo({ etiqueta, ayuda, valor, invalido, campoRef, onChange, className, maxLength, unaLinea }: {
  etiqueta: string;
  // Texto bajo el campo. El ejemplo va aquí y no dentro del campo, donde
  // parecía un motivo ya escrito.
  ayuda: string;
  valor: string;
  // true tras intentar enviar sin motivo: se resalta en rojo.
  invalido: boolean;
  campoRef: React.RefObject<HTMLElement | null>;
  onChange: (valor: string) => void;
  className?: string;
  maxLength?: number;
  unaLinea?: boolean;
}) {
  const comunes = {
    value: valor,
    maxLength,
    "aria-required": true,
    "aria-invalid": invalido,
    placeholder: "Escribe aquí el motivo",
  } as const;
  return (
    <label className={className}>
      <span>{etiqueta} *<b className="campo-obligatorio">Obligatorio</b></span>
      {unaLinea
        ? <input ref={(nodo) => { campoRef.current = nodo; }} {...comunes} onChange={(e) => onChange(e.target.value)} />
        : <textarea ref={(nodo) => { campoRef.current = nodo; }} rows={3} {...comunes} onChange={(e) => onChange(e.target.value)} />}
      <small className={`campo-ayuda${invalido ? " error" : ""}`}>{invalido ? "Este campo está vacío: escribe el motivo para poder continuar." : ayuda}</small>
    </label>
  );
}

// Lo que hace falta para enviar, a la vista desde que se abre el formulario.
export function Requisitos({ items, resaltar }: { items: { listo: boolean; texto: string }[]; resaltar: boolean }) {
  const incompleto = items.some((item) => !item.listo);
  return (
    <ul className={`requisitos-envio${resaltar && incompleto ? " resaltar" : ""}`} aria-label="Requisitos para enviar" aria-live="polite">
      {items.map((item) => (
        <li key={item.texto} className={item.listo ? "listo" : "falta"}>{item.listo ? <CircleCheck size={15} aria-hidden /> : <Circle size={15} aria-hidden />}<span>{item.listo ? "" : "Falta: "}{item.texto}</span></li>
      ))}
    </ul>
  );
}
