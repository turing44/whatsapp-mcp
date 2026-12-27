import nodemailer from 'nodemailer'
import {coverageOf,shouldRetry} from './receiver.js'

export function smtpDelivery(smtp,origin) {
  if(!smtp?.host) return
  const {host,port=465,user,password,from,to}=smtp
  const sender=nodemailer.createTransport({host,port,secure:port===465,requireTLS:true,
    auth:{user,pass:password},disableFileAccess:true,disableUrlAccess:true,connectionTimeout:10000,
    dnsTimeout:10000,greetingTimeout:10000,socketTimeout:20000})
  return names=>sender.sendMail({from,to,subject:'Archivo familiar · Revisar servicio',
    text:'Se requiere atención en '+origin+'. Incidencias persistentes en '+names.join(', ')+'. Revisa el panel y el estado de los contenedores.'})
}

// El correo nunca retiene el mantenimiento ni desencadena envíos paralelos.
export function createNotifier(send,{now=Date.now,onFailure=()=>console.error('No se pudo entregar la alerta por correo.')}={}) {
  const alerts=new Map()
  let sending
  return {
    observe(name,condition) {
      if(!condition) alerts.delete(name)
      else if(!alerts.has(name)) alerts.set(name,{next:now()+5*60000})
    },
    dispatch(){
      if(sending || !send) return sending
      const due=[...alerts].filter(([,alert])=>alert.next<=now())
      if(!due.length) return
      function postpone(ms) {for(const [,alert] of due) alert.next=now()+ms}
      sending=Promise.resolve().then(()=>send(due.map(([name])=>name)))
        .then(()=>postpone(3600000),()=>{postpone(60000);onFailure()})
        .finally(()=>{sending=undefined})
      return sending
    }
  }
}

export async function maintainReceivers(rows,bridge,observe) {
  let failed=false
  const todo=rows.values()
  async function worker() {
    for(const {profile,generation} of todo) {
      try {
        let status=await bridge('status',profile)
        if(shouldRetry(status) || status.generation<generation)
          status=await bridge('start',profile,{generation})
        const current=coverageOf(status)
        observe('receptor '+profile,current.state!=='connected' || current.pending>0 ||
          Date.parse(current.gap_since)>Date.now()-3600000)
      } catch { failed=true }
    }
  }
  await Promise.all(Array.from({length:Math.min(rows.length,5)},worker))
  observe('proveedor',failed)
}
