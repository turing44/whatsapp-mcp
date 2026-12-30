const form = document.querySelector('form[action="/access"]')
const search = document.querySelector('#find')
const filter = document.querySelector('#filter')
const rows = Array.from(form.querySelectorAll('label.entry'), label => ({
  label, box: label.querySelector('input'), text: normalize(label.textContent)
}))
function normalize(text) {
  return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
}
function update() {
  const match = normalize(search.value.trim())
  let visible = 0, hidden = 0
  const changes = []
  for (const { label, box, text } of rows) {
    if (box.checked !== box.defaultChecked) changes.push([box.value, box.checked])
    if (!box.checked) hidden++
    label.hidden = !text.includes(match) || (filter.value === 'hidden' ? box.checked :
      filter.value !== 'all' && filter.value !== label.dataset.category)
    if (!label.hidden) visible++
  }
  document.querySelector('#total').textContent = visible + ' de ' + rows.length + ' en la lista · ' + hidden + ' sin acceso'
  document.querySelector('#empty').hidden = visible > 0
  form.elements.changes.value = JSON.stringify(changes)
  const button = form.querySelector('button')
  button.disabled = !changes.length
  button.textContent = changes.length ? 'Guardar cambios (' + changes.length + ')' : 'Guardar cambios'
}
search.addEventListener('input', update)
filter.addEventListener('change', update)
form.addEventListener('change', update)
form.addEventListener('submit', update)
window.addEventListener('pageshow', update)
update()
